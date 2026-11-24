import "server-only";
import { openDeadlineCutoff, toDateInputValue } from "@/lib/format";
import type { JobStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AppError, ForbiddenError } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS, type Permission } from "@/modules/access-control/permissions";
import { assertJobAccess } from "@/modules/access-control/scope";
import { replaceJobSkills } from "@/modules/candidates/skills";
import type { JobInput } from "@/modules/jobs/schemas";
import { COMPENSATION_TYPE_LABELS, COUNTRY_LABELS, EMPLOYMENT_TYPE_LABELS, JOB_STATUS_LABELS, WORK_ARRANGEMENT_LABELS } from "@/config/options";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { recordAudit, staffActor } from "@/modules/audit/record";

function jobData(input: JobInput) {
  return {
    title: input.title,
    description: input.description,
    responsibilities: input.responsibilities ?? null,
    minExperience: input.minExperience ?? null,
    maxExperience: input.maxExperience ?? null,
    education: input.education ?? null,
    country: input.country,
    // "state" keeps the first selection so code that reads only the single column still works.
    // Remote jobs: the schema returns no states and no city, so all three are cleared.
    state: input.states[0] ?? null,
    states: input.states,
    city: input.city,
    workArrangement: input.workArrangement,
    employmentType: input.employmentType,
    compensationMin: input.compensationMin ?? null,
    compensationMax: input.compensationMax ?? null,
    currency: input.currency,
    compensationType: input.compensationType,
    salaryPublic: input.salaryPublic,
    applicationDeadline: input.applicationDeadline ?? null,
  };
}

const auditJobInclude = { skills: { include: { skill: true } }, client: { select: { name: true } } } as const;

/** A job as the audit logs describe it. */
function jobAuditView(job: Prisma.JobGetPayload<{ include: typeof auditJobInclude }>) {
  const skills = (type: "REQUIRED" | "PREFERRED") => job.skills.filter((s) => s.type === type).map((s) => s.skill.name).sort();
  return {
    Title: job.title,
    Description: job.description,
    Responsibilities: job.responsibilities,
    "Required skills": skills("REQUIRED"),
    "Preferred skills": skills("PREFERRED"),
    "Minimum experience": job.minExperience,
    "Maximum experience": job.maxExperience,
    Education: job.education,
    Country: COUNTRY_LABELS[job.country],
    "States / provinces": job.states,
    City: job.city,
    "Work arrangement": WORK_ARRANGEMENT_LABELS[job.workArrangement],
    "Employment type": EMPLOYMENT_TYPE_LABELS[job.employmentType],
    "Compensation minimum": job.compensationMin?.toString(),
    "Compensation maximum": job.compensationMax?.toString(),
    Currency: job.currency,
    "Compensation type": COMPENSATION_TYPE_LABELS[job.compensationType],
    "Salary shown publicly": job.salaryPublic,
    "Application deadline": toDateInputValue(job.applicationDeadline),
    Source: job.client?.name,
    "End Client": job.endClient,
  };
}

const jobLabel = (job: { displayId: string; title: string }) => `${job.displayId} (${job.title})`;

/** A client that is missing or inactive was picked on the job form. */
export class InvalidJobClientError extends AppError {
  constructor() {
    super("Select an active source, or No source.");
    this.name = "InvalidJobClientError";
  }
}

/**
 * The client to save on a job. Undefined leaves the job's client unchanged: staff without the
 * client.view permission never see the field, so whatever they submit is ignored. A new choice
 * must be an existing, active client; keeping the current (possibly inactive) client is allowed.
 */
async function jobClientId(ctx: StaffContext, requested: string | undefined, current: string | null): Promise<string | null | undefined> {
  if (!ctx.can(PERMISSIONS.CLIENT_VIEW)) return undefined;
  const id = requested ?? null;
  if (id === null || id === current) return id;
  const client = await prisma.client.findUnique({ where: { id }, select: { isActive: true } });
  if (!client?.isActive) throw new InvalidJobClientError();
  return id;
}

/** The end client to save. As with the client, what staff without client.view submit is ignored. */
function jobEndClient(ctx: StaffContext, input: JobInput): string | null | undefined {
  return ctx.can(PERMISSIONS.CLIENT_VIEW) ? (input.endClient ?? null) : undefined;
}

/**
 * Creates a job in DRAFT status together with its case file, atomically.
 * The database assigns the Job ID and Case File ID from sequences.
 */
export async function createJob(ctx: StaffContext, input: JobInput) {
  const clientId = await jobClientId(ctx, input.clientId, null);
  return prisma.$transaction(async (tx) => {
    const job = await tx.job.create({
      data: {
        ...jobData(input),
        clientId: clientId ?? null,
        endClient: jobEndClient(ctx, input) ?? null,
        status: "DRAFT",
        createdById: ctx.user.id,
        caseFile: { create: {} },
      },
      include: { caseFile: true },
    });
    await replaceJobSkills(tx, job.id, input.requiredSkills, input.preferredSkills);
    const actor = staffActor(ctx);
    await recordAudit(
      tx,
      { actor, module: "jobs", action: "CREATE", entityId: job.id, recordRef: job.displayId, recordName: job.title, description: `Created job ${jobLabel(job)}` },
      { actor, module: "case-files", action: "CREATE", entityId: job.caseFile!.id, recordRef: job.caseFile!.displayId, recordName: job.title, description: `Case file ${job.caseFile!.displayId} created for job ${jobLabel(job)}` },
    );
    return job;
  });
}

/** Updates job details. Never touches status or the original posted date. */
export async function updateJob(ctx: StaffContext, jobId: string, input: JobInput) {
  await assertJobAccess(ctx, jobId);
  const current = await prisma.job.findUniqueOrThrow({ where: { id: jobId }, select: { clientId: true } });
  const clientId = await jobClientId(ctx, input.clientId, current.clientId);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM jobs WHERE id = ${jobId}::uuid FOR UPDATE`; // "before" is what this edit replaces
    const before = await tx.job.findUniqueOrThrow({ where: { id: jobId }, include: auditJobInclude });
    const job = await tx.job.update({ where: { id: jobId }, data: { ...jobData(input), clientId, endClient: jobEndClient(ctx, input) } });
    await replaceJobSkills(tx, jobId, input.requiredSkills, input.preferredSkills);
    const after = await tx.job.findUniqueOrThrow({ where: { id: jobId }, include: auditJobInclude });
    const changes = auditChanges(jobAuditView(before), jobAuditView(after), ["Description", "Responsibilities"]);
    if (changes.length) {
      await recordAudit(tx, {
        actor: staffActor(ctx), module: "jobs", action: "UPDATE", entityId: job.id, recordRef: job.displayId, recordName: job.title,
        description: `Updated ${changedFields(changes)} of job ${jobLabel(job)}`, changes,
      });
    }
    return job;
  });
}

export type JobStatusAction = "publish" | "close" | "archive" | "reopen" | "unarchive";

const TRANSITIONS: Record<JobStatusAction, { from: JobStatus[]; to: JobStatus; permission: Permission }> = {
  publish: { from: ["DRAFT"], to: "PUBLISHED", permission: PERMISSIONS.JOB_PUBLISH },
  reopen: { from: ["CLOSED"], to: "PUBLISHED", permission: PERMISSIONS.JOB_PUBLISH },
  close: { from: ["PUBLISHED"], to: "CLOSED", permission: PERMISSIONS.JOB_CLOSE },
  archive: { from: ["DRAFT", "CLOSED"], to: "ARCHIVED", permission: PERMISSIONS.JOB_CLOSE },
  unarchive: { from: ["ARCHIVED"], to: "CLOSED", permission: PERMISSIONS.JOB_CLOSE },
};

export function allowedJobActions(status: JobStatus): JobStatusAction[] {
  return (Object.keys(TRANSITIONS) as JobStatusAction[]).filter((a) => TRANSITIONS[a].from.includes(status));
}

/**
 * Status transitions. The first publication sets publishedAt (the public "posted
 * date"); re-opening or editing never resets it.
 */
export async function changeJobStatus(ctx: StaffContext, jobId: string, action: JobStatusAction) {
  const rule = TRANSITIONS[action];
  if (!ctx.can(rule.permission)) throw new ForbiddenError();
  await assertJobAccess(ctx, jobId);

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM jobs WHERE id = ${jobId}::uuid FOR UPDATE`; // serialize transitions
    const job = await tx.job.findUniqueOrThrow({ where: { id: jobId } });
    if (!rule.from.includes(job.status)) throw new AppError(`This job is ${JOB_STATUS_LABELS[job.status].toLowerCase()} and cannot be changed this way.`);
    const now = new Date();
    // A draft archived before it was ever published goes back to draft: "Closed" jobs are public.
    const to = action === "unarchive" && !job.publishedAt ? "DRAFT" : rule.to;
    if (rule.to === "PUBLISHED" && job.applicationDeadline && job.applicationDeadline < openDeadlineCutoff(now)) {
      throw new AppError("The application deadline has passed. Edit the job and set a future deadline (or clear it) before publishing.");
    }
    const updated = await tx.job.update({
      where: { id: jobId },
      data: {
        status: to,
        publishedAt: rule.to === "PUBLISHED" ? (job.publishedAt ?? now) : undefined,
        // Unarchiving keeps the date the job was really closed.
        closedAt: to === "CLOSED" ? (action === "unarchive" ? (job.closedAt ?? now) : now) : rule.to === "PUBLISHED" ? null : undefined,
      },
    });
    await recordAudit(tx, {
      actor: staffActor(ctx), module: "jobs", action: "STATUS_CHANGE", entityId: job.id, recordRef: job.displayId, recordName: job.title,
      description: `Changed the status of job ${jobLabel(job)} from ${JOB_STATUS_LABELS[job.status]} to ${JOB_STATUS_LABELS[updated.status]}`,
      changes: [{ field: "Status", before: JOB_STATUS_LABELS[job.status], after: JOB_STATUS_LABELS[updated.status] }],
    });
    return updated;
  });
}
