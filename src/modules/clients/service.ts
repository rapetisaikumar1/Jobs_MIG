import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { likeText } from "@/lib/utils";
import { AppError } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import type { ClientInput } from "@/modules/clients/schemas";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { recordAudit, staffActor } from "@/modules/audit/record";

const DUPLICATE_NAME = "A source with this name already exists.";

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function clientData(input: ClientInput) {
  return {
    name: input.name.trim(),
    contactName: input.contactName ?? null,
    contactEmail: input.contactEmail ?? null,
    contactPhone: input.contactPhone ?? null,
    website: input.website ?? null,
    notes: input.notes ?? null,
  };
}

const auditView = (c: ReturnType<typeof clientData>) => ({
  Name: c.name, "Contact name": c.contactName, "Contact email": c.contactEmail, "Contact phone": c.contactPhone, Website: c.website, Notes: c.notes,
});

const sourceRecord = (c: { id: string; name: string }) => ({ module: "sources" as const, entityId: c.id, recordName: c.name });

/** Concurrent edits are recorded as what each one really replaced. */
const lockClient = (tx: Prisma.TransactionClient, clientId: string) => tx.$executeRaw`SELECT 1 FROM clients WHERE id = ${clientId}::uuid FOR UPDATE`;

/** Friendly message before the insert; the unique index (lower(btrim(name))) is the real guard. */
async function assertNameAvailable(name: string, exceptId?: string) {
  const same = await prisma.client.findFirst({
    where: { name: { equals: likeText(name.trim()), mode: "insensitive" }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  if (same) throw new AppError(DUPLICATE_NAME);
}

async function loadClient(clientId: string) {
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, name: true } });
  if (!client) throw new AppError("Source not found.");
  return client;
}

export async function createClient(ctx: StaffContext, input: ClientInput) {
  await assertNameAvailable(input.name);
  try {
    return await prisma.$transaction(async (tx) => {
      const client = await tx.client.create({ data: { ...clientData(input), createdById: ctx.user.id }, select: { id: true, name: true } });
      await recordAudit(tx, { actor: staffActor(ctx), ...sourceRecord(client), action: "CREATE", description: `Created source ${client.name}` });
      return client;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError(DUPLICATE_NAME);
    throw error;
  }
}

export async function updateClient(ctx: StaffContext, clientId: string, input: ClientInput) {
  await loadClient(clientId);
  await assertNameAvailable(input.name, clientId);
  try {
    return await prisma.$transaction(async (tx) => {
      await lockClient(tx, clientId);
      const before = await tx.client.findUniqueOrThrow({ where: { id: clientId } });
      const client = await tx.client.update({ where: { id: clientId }, data: clientData(input) });
      const changes = auditChanges(auditView(before), auditView(client), ctx.can(PERMISSIONS.CLIENT_VIEW) ? ["Notes"] : "all");
      if (changes.length) {
        await recordAudit(tx, { actor: staffActor(ctx), ...sourceRecord(client), action: "UPDATE", description: `Updated ${changedFields(changes)} of source ${client.name}`, changes });
      }
      return { id: client.id, name: client.name };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError(DUPLICATE_NAME);
    throw error;
  }
}

/** Inactive clients can't be picked for new jobs; jobs already linked to them keep the link. */
export async function setClientActive(ctx: StaffContext, clientId: string, active: boolean) {
  await loadClient(clientId);
  return prisma.$transaction(async (tx) => {
    await lockClient(tx, clientId);
    const before = await tx.client.findUniqueOrThrow({ where: { id: clientId }, select: { isActive: true } });
    const client = await tx.client.update({ where: { id: clientId }, data: { isActive: active }, select: { id: true, name: true } });
    if (before.isActive !== active) {
      const label = (on: boolean) => (on ? "Active" : "Inactive");
      await recordAudit(tx, {
        actor: staffActor(ctx), ...sourceRecord(client), action: active ? "ACTIVATE" : "DEACTIVATE", description: `${active ? "Reactivated" : "Deactivated"} source ${client.name}`,
        changes: [{ field: "Status", before: label(before.isActive), after: label(active) }],
      });
    }
    return client;
  });
}

/** Only a client with no jobs can be deleted (the foreign key also refuses it). */
export async function deleteClient(ctx: StaffContext, clientId: string) {
  const client = await loadClient(clientId);
  const jobs = await prisma.job.count({ where: { clientId } });
  if (jobs > 0) {
    throw new AppError(`${client.name} has ${jobs} job${jobs === 1 ? "" : "s"} and can't be deleted. Deactivate the source instead.`);
  }
  try {
    await prisma.$transaction(async (tx) => {
      await tx.client.delete({ where: { id: clientId } });
      await recordAudit(tx, { actor: staffActor(ctx), ...sourceRecord(client), action: "DELETE", description: `Deleted source ${client.name}` });
    });
  } catch (error) {
    // A job was linked between the count and the delete (ON DELETE RESTRICT).
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2003" || error.code === "P2014")) {
      throw new AppError(`${client.name} has jobs and can't be deleted. Deactivate the source instead.`);
    }
    throw error;
  }
  return client;
}
