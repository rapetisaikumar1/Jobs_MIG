import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { cutText, stripControlChars } from "@/lib/utils";
import { fullName } from "@/lib/format";
import { allowRequest } from "@/lib/memory-rate-limit";
import { uuid } from "@/lib/validation";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS as P } from "@/modules/access-control/permissions";
import type { AuditAction, AuditChange, AuditModule, AuditStatus } from "@/modules/audit/catalog";

// Writing audit entries. Successful changes are recorded in the same transaction as the change
// (recordAudit with the transaction client), so neither can be saved without the other. Events
// that happen outside the database (sign-in, sign-out, passwords) and failures are recorded with
// recordAuditSafely, which never turns a logging problem into a failed request.
//
// Never pass passwords, tokens or codes to any field.

type Db = Prisma.TransactionClient | typeof prisma;

export type AuditActor = { id: string | null; name: string; email: string | null; roles: string[] };

export type AuditEntry = {
  actor: AuditActor;
  module: AuditModule;
  action: AuditAction;
  status?: AuditStatus;
  /** Internal id of the record. */
  entityId?: string | null;
  /** Human-readable id (MIG-JOB-000001, an email address). */
  recordRef?: string | null;
  recordName?: string | null;
  description: string;
  /** Why it failed, as shown to the user. */
  reason?: string | null;
  changes?: AuditChange[];
};

/** Roles shown for people who don't have staff roles. */
export const CANDIDATE_ROLE = "Candidate";
export const SIGNED_OUT: AuditActor = { id: null, name: "Not signed in", email: null, roles: [] };

export function staffActor(ctx: StaffContext): AuditActor {
  return { id: ctx.user.id, name: fullName(ctx.user), email: ctx.user.email, roles: ctx.roleNames };
}

export function candidateActor(user: { id: string; firstName: string; lastName: string; email: string }): AuditActor {
  return { id: user.id, name: fullName(user), email: user.email, roles: [CANDIDATE_ROLE] };
}

/** The account's name and current roles, for events outside a staff or candidate context. */
export async function actorForUser(userId: string): Promise<AuditActor | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, firstName: true, lastName: true, type: true, roles: { select: { role: { select: { name: true } } }, orderBy: { assignedAt: "asc" } } },
  });
  if (!user) return null;
  return user.type === "CANDIDATE" ? candidateActor(user) : { id: user.id, name: fullName(user), email: user.email, roles: user.roles.map((r) => r.role.name) };
}

const clean = (value: string | null | undefined, max: number) => (value ? cutText(stripControlChars(value), max).trim() || null : null);

function toRow(entry: AuditEntry): Prisma.AuditLogCreateManyInput {
  const actorName = clean(entry.actor.name, 200) ?? "Unknown";
  const recordRef = clean(entry.recordRef, 200);
  const recordName = clean(entry.recordName, 300);
  const description = clean(entry.description, 1000) ?? "";
  const reason = clean(entry.reason, 500);
  const entityId = clean(entry.entityId, 100);
  return {
    id: randomUUID(),
    actorId: entry.actor.id,
    actorName,
    actorEmail: entry.actor.email,
    actorRoles: entry.actor.roles,
    module: entry.module,
    action: entry.action,
    status: entry.status ?? "SUCCESS",
    entityId,
    recordRef,
    recordName,
    description,
    reason,
    changes: entry.changes?.length ? (entry.changes as unknown as Prisma.InputJsonValue) : undefined,
    searchText: [actorName, entry.actor.email, recordRef, recordName, entityId, description, reason].filter(Boolean).join(" "),
  };
}

/** Records entries; a failure is thrown (so an enclosing transaction rolls back). */
export async function recordAudit(db: Db, ...entries: AuditEntry[]): Promise<void> {
  if (entries.length) await db.auditLog.createMany({ data: entries.map(toRow) });
}

/** Records entries about something that has already happened; problems are only logged. */
export async function recordAuditSafely(...entries: AuditEntry[]): Promise<void> {
  try {
    if (entries.some((e) => e.status === "FAILED" && !allowFailureEntry(e.actor.id))) return;
    await recordAudit(prisma, ...entries);
  } catch (error) {
    console.error("[audit] could not record", entries.map((e) => `${e.module}:${e.action}`).join(", "), error);
  }
}

type RecordLabel = { ref: string | null; name: string | null };

/** Current names of records by id, for entries made without one. */
export async function recordLabels(module: string, ids: string[]): Promise<Map<string, RecordLabel>> {
  const where = { id: { in: ids.filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) } };
  if (!where.id.in.length) return new Map();
  const map = <T extends { id: string }>(rows: T[], label: (row: T) => RecordLabel) => new Map(rows.map((r) => [r.id, label(r)]));
  switch (module) {
    case "jobs":
      return map(await prisma.job.findMany({ where, select: { id: true, displayId: true, title: true } }), (r) => ({ ref: r.displayId, name: r.title }));
    case "applications":
      return map(
        await prisma.application.findMany({ where, select: { id: true, displayId: true, candidate: { select: { firstName: true, lastName: true } } } }),
        (r) => ({ ref: r.displayId, name: fullName(r.candidate) }),
      );
    case "sources":
      return map(await prisma.client.findMany({ where, select: { id: true, name: true } }), (r) => ({ ref: null, name: r.name }));
    case "users":
      return map(await prisma.user.findMany({ where: { ...where, type: "STAFF" }, select: { id: true, email: true, firstName: true, lastName: true } }), (r) => ({ ref: r.email, name: fullName(r) }));
    case "roles":
      return map(await prisma.role.findMany({ where, select: { id: true, name: true } }), (r) => ({ ref: null, name: r.name }));
    case "case-files":
      return map(await prisma.document.findMany({ where, select: { id: true, fileName: true, application: { select: { displayId: true } } } }), (r) => ({ ref: r.application?.displayId ?? null, name: r.fileName }));
    default:
      return new Map();
  }
}

/** What an action was about to do, so that it can be recorded if it fails. */
export type AuditIntent = {
  by: "staff" | "candidate";
  module: AuditModule;
  action: AuditAction;
  /** Completes "Tried to …". */
  attempt: string;
  /** As sent by the browser; only a valid id is kept. */
  entityId?: unknown;
};

/**
 * Failures cost the user nothing to repeat and entries can't be deleted, so each user's are capped
 * (per server instance). Successful changes are never capped.
 */
export function allowFailureEntry(actorId: string | null): boolean {
  if (!actorId || allowRequest(`audit-failure:${actorId}`, 30, 60_000)) return true;
  console.warn("[audit] too many failures in a minute; not recording more for now", actorId);
  return false;
}

/**
 * Records a failed action by the signed-in user. The user always comes from the session. Nothing
 * is recorded for anonymous calls (anyone on the internet could fill the log).
 */
export async function recordFailure(intent: AuditIntent, reason: string): Promise<void> {
  try {
    const { actor, staff } = await currentActor(intent.by);
    if (!actor || !allowFailureEntry(actor.id)) return;
    const parsed = uuid.safeParse(intent.entityId);
    const entityId = parsed.success ? parsed.data.toLowerCase() : null;
    const label = staff && entityId ? await visibleLabel(staff, intent.module, entityId) : undefined;
    await recordAudit(prisma, {
      actor, module: intent.module, action: intent.action, status: "FAILED", entityId,
      recordRef: label?.ref, recordName: label?.name, description: `Tried to ${intent.attempt}`, reason,
    });
  } catch (error) {
    console.error("[audit] could not record a failure", intent.module, intent.action, error);
  }
}

/** The record's name, only if the user may see it: their own log must not reveal records they can't open. */
async function visibleLabel(ctx: StaffContext, module: AuditModule, id: string): Promise<RecordLabel | undefined> {
  const { jobScopeWhere, applicationScopeWhere } = await import("@/modules/access-control/scope");
  const allowed = {
    jobs: async () => (await prisma.job.count({ where: { AND: [{ id }, jobScopeWhere(ctx)] } })) > 0,
    applications: async () => ctx.can(P.APPLICATION_VIEW) && (await prisma.application.count({ where: { AND: [{ id }, applicationScopeWhere(ctx)] } })) > 0,
    sources: async () => ctx.can(P.CLIENT_VIEW),
    users: async () => ctx.can(P.USER_MANAGE),
    roles: async () => ctx.can(P.ROLE_MANAGE),
  } as Partial<Record<AuditModule, () => Promise<boolean>>>;
  return (await allowed[module]?.()) ? (await recordLabels(module, [id])).get(id) : undefined;
}

async function currentActor(by: AuditIntent["by"]): Promise<{ actor: AuditActor | null; staff?: StaffContext }> {
  // Loaded on demand: these modules depend (indirectly) on the code that records entries.
  const { getAuthUserStrict, getCandidateContextStrict } = await import("@/modules/auth/session");
  if (by === "staff") {
    const { getStaffContextStrict } = await import("@/modules/access-control/context");
    const staff = await getStaffContextStrict();
    if (staff) return { actor: staffActor(staff), staff };
  } else {
    const candidate = await getCandidateContextStrict();
    if (candidate) return { actor: candidateActor(candidate.user) };
  }
  // Signed in, but not as someone who can do this (e.g. a candidate calling a staff action).
  const user = await getAuthUserStrict();
  return { actor: user ? await actorForUser(user.id) : null };
}
