import "server-only";
import { Prisma, type ApplicationStatus, type Document } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AppError } from "@/lib/action-result";
import { fullName, isDeadlinePassed } from "@/lib/format";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import { assertApplicationAccess } from "@/modules/access-control/scope";
import type { CandidateContext } from "@/modules/auth/session";
import { buildCandidateSnapshot } from "@/modules/candidates/snapshot";
import { activateDocuments, stageDocumentCopy, verifyPendingUploads } from "@/modules/documents/service";
import type { ApplyInput } from "@/modules/applications/schemas";
import { APPLICATION_STATUS_LABELS } from "@/config/options";
import { candidateActor, recordAudit, staffActor } from "@/modules/audit/record";

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function loadProfileForSnapshot(candidateId: string) {
  return prisma.candidateProfile.findUniqueOrThrow({
    where: { id: candidateId },
    include: { skills: { include: { skill: true } }, defaultResume: true },
  });
}

/**
 * Candidate applies on the job portal. In one transaction this creates the
 * application (with its candidate snapshot), the application folder inside the
 * job's case file, the initial status history entry, and activates the documents.
 */
export async function submitPortalApplication(ctx: NonNullable<CandidateContext>, input: ApplyInput) {
  const job = await prisma.job.findUnique({ where: { id: input.jobId }, include: { caseFile: true } });
  if (!job || job.status !== "PUBLISHED" || isDeadlinePassed(job.applicationDeadline)) {
    throw new AppError("This job is no longer accepting applications.");
  }
  if (!job.caseFile) throw new Error(`Job ${job.displayId} has no case file`);

  const candidateId = ctx.profile.id;
  const existing = await prisma.application.findUnique({ where: { candidateId_jobId: { candidateId, jobId: job.id } } });
  if (existing) throw new AppError("You have already applied for this job.");

  const profile = await loadProfileForSnapshot(candidateId);
  if (!profile.phone) throw new AppError("Please add a phone number to your profile before applying.");

  // Check the extra documents first, so a rejected one doesn't leave a staged resume copy behind.
  const extraIds = [input.coverLetterDocumentId, ...input.supportingDocumentIds].filter((id): id is string => !!id);
  const expected = Object.fromEntries([
    ...(input.coverLetterDocumentId ? [[input.coverLetterDocumentId, "COVER_LETTER" as const]] : []),
    ...input.supportingDocumentIds.map((id) => [id, "SUPPORTING" as const]),
  ]);
  const extras = await verifyPendingUploads(extraIds, ctx.user.id, expected);

  // Stage the application's own copy of each document (storage work happens outside the transaction).
  let resume: Document;
  let profileResumeCopy: Document | null = null;
  if (input.resumeChoice === "profile") {
    if (!profile.defaultResume || profile.defaultResume.status !== "ACTIVE") {
      throw new AppError("Upload a resume or add a default resume to your profile.");
    }
    resume = await stageDocumentCopy(profile.defaultResume, ctx.user.id);
  } else {
    [resume] = await verifyPendingUploads([input.resumeDocumentId!], ctx.user.id, { [input.resumeDocumentId!]: "RESUME" });
    if (input.saveAsDefaultResume) profileResumeCopy = await stageDocumentCopy(resume, ctx.user.id);
  }

  const snapshot = buildCandidateSnapshot(profile, resume);

  try {
    return await prisma.$transaction(async (tx) => {
      // Re-check under a share lock: changeJobStatus takes FOR UPDATE on the job, so a close or
      // archive happening right now either finishes first (and we refuse) or waits for us.
      const [current] = await tx.$queryRaw<{ status: string; application_deadline: Date | null }[]>`
        SELECT status::text AS status, application_deadline FROM jobs WHERE id = ${job.id}::uuid FOR SHARE`;
      if (!current || current.status !== "PUBLISHED" || isDeadlinePassed(current.application_deadline)) {
        throw new AppError("This job is no longer accepting applications.");
      }
      const application = await tx.application.create({
        data: {
          candidateId,
          jobId: job.id,
          source: "JOB_PORTAL",
          status: "APPLIED",
          relevantExperienceYears: input.relevantExperienceYears ?? null,
          relevantExperienceSummary: input.relevantExperienceSummary ?? null,
          availability: input.availability,
          workAuthorizationResponse: input.workAuthorizationResponse ?? null,
          additionalComments: input.additionalComments ?? null,
          candidateSnapshot: snapshot as unknown as Prisma.InputJsonValue,
          folder: { create: { caseFileId: job.caseFile!.id } },
          statusHistory: { create: { toStatus: "APPLIED", note: "Submitted on the job portal" } },
        },
        include: { folder: true },
      });
      await activateDocuments(tx, [resume, ...extras], {
        candidateId,
        applicationId: application.id,
        folderId: application.folder!.id,
      });
      if (profileResumeCopy) {
        await activateDocuments(tx, [profileResumeCopy], { candidateId });
        await tx.candidateProfile.update({ where: { id: candidateId }, data: { defaultResumeId: profileResumeCopy.id } });
      }
      const actor = candidateActor(ctx.user);
      const files = 1 + extras.length;
      await recordAudit(
        tx,
        {
          actor, module: "applications", action: "CREATE", entityId: application.id, recordRef: application.displayId, recordName: fullName(profile),
          description: `Applied for job ${job.displayId} (${job.title}): application ${application.displayId}`,
        },
        {
          actor, module: "case-files", action: "UPLOAD", entityId: application.folder!.id, recordRef: application.folder!.displayId, recordName: fullName(profile),
          description: `Application folder ${application.folder!.displayId} with ${files} document${files === 1 ? "" : "s"} added to case file ${job.caseFile!.displayId}`,
        },
      );
      return { id: application.id, displayId: application.displayId, jobDisplayId: job.displayId };
    });
  } catch (error) {
    // Concurrent double-submit: the unique (candidate, job) constraint wins. Staged copies are cleaned up by cron.
    if (isUniqueViolation(error)) throw new AppError("You have already applied for this job.");
    throw error;
  }
}

const auditApplicationInclude = {
  candidate: { select: { firstName: true, lastName: true } },
  assignedRecruiter: { select: { firstName: true, lastName: true } },
} as const;

type AuditedApplication = { id: string; displayId: string; candidate: { firstName: string; lastName: string } };

/** The application in an audit entry; its ID and candidate only if the user may see applications. */
function auditedApplication(ctx: StaffContext, a: AuditedApplication) {
  if (!ctx.can(PERMISSIONS.APPLICATION_VIEW)) return { label: "an application", record: { entityId: a.id } };
  return { label: `application ${a.displayId} (${fullName(a.candidate)})`, record: { entityId: a.id, recordRef: a.displayId, recordName: fullName(a.candidate) } };
}

export async function updateApplicationStatus(
  ctx: StaffContext,
  input: { applicationId: string; status: ApplicationStatus; note?: string },
) {
  await assertApplicationAccess(ctx, input.applicationId);
  await prisma.$transaction(async (tx) => {
    // Row lock: concurrent changes are serialized so each history row's fromStatus is the
    // status it actually replaced (without it, simultaneous updates recorded stale fromStatus).
    await tx.$executeRaw`SELECT 1 FROM applications WHERE id = ${input.applicationId}::uuid FOR UPDATE`;
    const current = await tx.application.findUniqueOrThrow({ where: { id: input.applicationId }, include: auditApplicationInclude });
    if (current.status === input.status) throw new AppError("The application already has this status.");
    await tx.application.update({ where: { id: current.id }, data: { status: input.status } });
    await tx.applicationStatusHistory.create({
      data: {
        applicationId: current.id,
        fromStatus: current.status,
        toStatus: input.status,
        changedById: ctx.user.id,
        note: input.note ?? null,
        // Taken after the lock; the column default (transaction start) can order rows wrongly.
        changedAt: new Date(),
      },
    });
    const audited = auditedApplication(ctx, current);
    const [from, to] = [APPLICATION_STATUS_LABELS[current.status], APPLICATION_STATUS_LABELS[input.status]];
    await recordAudit(tx, {
      actor: staffActor(ctx), module: "applications", action: "STATUS_CHANGE", ...audited.record,
      description: `Changed the status of ${audited.label} from ${from} to ${to}`,
      changes: [{ field: "Status", before: from, after: to }],
    });
  });
}

export async function addApplicationNote(ctx: StaffContext, applicationId: string, body: string) {
  await assertApplicationAccess(ctx, applicationId);
  await prisma.$transaction(async (tx) => {
    await tx.applicationNote.create({ data: { applicationId, authorId: ctx.user.id, body } });
    const application = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, include: auditApplicationInclude });
    const audited = auditedApplication(ctx, application);
    // The note itself stays on the application only.
    await recordAudit(tx, {
      actor: staffActor(ctx), module: "applications", action: "NOTE", ...audited.record,
      description: `Added an internal note to ${audited.label}`,
    });
  });
}

export async function assignApplicationRecruiter(ctx: StaffContext, applicationId: string, recruiterId: string | null) {
  await assertApplicationAccess(ctx, applicationId);
  const staff = recruiterId ? await prisma.user.findFirst({ where: { id: recruiterId, type: "STAFF", isActive: true } }) : null;
  if (recruiterId && !staff) throw new AppError("Select an active staff member.");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM applications WHERE id = ${applicationId}::uuid FOR UPDATE`;
    const current = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, include: auditApplicationInclude });
    await tx.application.update({ where: { id: applicationId }, data: { assignedRecruiterId: recruiterId } });
    if (current.assignedRecruiterId === recruiterId) return;
    const audited = auditedApplication(ctx, current);
    await recordAudit(tx, {
      actor: staffActor(ctx), module: "applications", action: "ASSIGN", ...audited.record,
      description: staff ? `Assigned ${audited.label} to ${fullName(staff)}` : `Removed the recruiter from ${audited.label}`,
      changes: [{ field: "Assigned recruiter", before: current.assignedRecruiter ? fullName(current.assignedRecruiter) : null, after: staff ? fullName(staff) : null }],
    });
  });
}
