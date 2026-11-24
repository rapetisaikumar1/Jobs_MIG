import "server-only";
import type { Prisma } from "@prisma/client";
import { cutText, likeText } from "@/lib/utils";
import { prisma } from "@/lib/prisma";
import type { StaffContext } from "@/modules/access-control/context";
import { jobScopeWhere } from "@/modules/access-control/scope";
import { param, type SearchParams } from "@/lib/pagination";
import { clientFilterWhere, endClientMatch, jobClientSelect, parseClientFilter, visibleClient, visibleEndClient, type ClientFilter } from "@/modules/jobs/queries";

/** Application folders shown per page inside one case file. */
export const CASE_FOLDER_PAGE_SIZE = 50;

const like = (text: string) => ({ contains: likeText(text), mode: "insensitive" as const });
const personName = { select: { firstName: true, lastName: true } } as const;

/**
 * A job's case file with one folder per application. The folder tree is virtual:
 * Job -> Case File -> Application Folder -> Documents, all driven by relationships.
 */
export async function getCaseFile(
  ctx: StaffContext,
  jobDisplayId: string,
  q: string | undefined,
  page = 1,
  pageSize = CASE_FOLDER_PAGE_SIZE,
) {
  const found = await prisma.job.findFirst({
    where: { AND: [{ displayId: jobDisplayId.toUpperCase() }, jobScopeWhere(ctx)] },
    select: {
      displayId: true,
      title: true,
      status: true,
      createdAt: true,
      createdBy: personName,
      client: jobClientSelect,
      endClient: true,
      caseFile: { select: { id: true, displayId: true, createdAt: true } },
    },
  });
  if (!found?.caseFile) return null;

  // "Jane Smith": every word must match the first or last name (as in the applications list).
  const words = (q ?? "").split(/\s+/).filter(Boolean);
  const fullName: Prisma.ApplicationWhereInput[] =
    words.length > 1 ? [{ candidate: { AND: words.map((w) => ({ OR: [{ firstName: like(w) }, { lastName: like(w) }] })) } }] : [];
  const folderWhere: Prisma.CaseFolderWhereInput = {
    caseFileId: found.caseFile.id,
    ...(q
      ? {
          application: {
            OR: [
              { displayId: like(q) },
              { candidate: { firstName: like(q) } },
              { candidate: { lastName: like(q) } },
              { candidate: { email: like(q) } },
              { candidate: { displayId: like(q) } },
              { candidate: { skills: { some: { skill: { name: like(q) } } } } },
              ...fullName,
            ],
          },
        }
      : {}),
  };

  // Counted for this case file only (relation _count would group every folder).
  const [folderTotal, matching, folders] = await Promise.all([
    prisma.caseFolder.count({ where: { caseFileId: found.caseFile.id } }),
    q ? prisma.caseFolder.count({ where: folderWhere }) : null,
    prisma.caseFolder.findMany({
      where: folderWhere,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        displayId: true,
        createdAt: true,
        application: {
          select: {
            displayId: true,
            status: true,
            appliedAt: true,
            updatedAt: true,
            candidate: { select: { displayId: true, firstName: true, lastName: true } },
          },
        },
      },
    }),
  ]);
  // Count active documents only for these folders. Prisma's relation _count groups the
  // whole documents table on every call, which grows with total data.
  const docCounts = folders.length
    ? await prisma.document.groupBy({
        by: ["folderId"],
        where: { folderId: { in: folders.map((f) => f.id) }, status: "ACTIVE" },
        _count: { _all: true },
      })
    : [];
  const docsByFolder = new Map(docCounts.map((d) => [d.folderId, d._count._all]));

  const caseFile = { ...found.caseFile, _count: { folders: folderTotal } };
  return {
    job: { ...found, client: visibleClient(ctx, found.client), endClient: visibleEndClient(ctx, found.endClient), caseFile },
    caseFile,
    /** Folders matching the search (all folders when there is no search). */
    total: matching ?? folderTotal,
    folders: folders.map((f) => ({ ...f, _count: { documents: docsByFolder.get(f.id) ?? 0 } })),
  };
}

export type CaseFileListFilters = { q?: string; client?: ClientFilter };

/** The case files list's filters from its URL (also used by the export). */
export function parseCaseFileFilters(ctx: StaffContext, params: SearchParams): CaseFileListFilters {
  return { q: cutText(param(params, "q") ?? "", 100) || undefined, client: parseClientFilter(ctx, param(params, "client")) };
}

/** Case files in the user's scope that match the filters (the list and the export use the same query). */
export function caseFilesWhere(ctx: StaffContext, filters: CaseFileListFilters): Prisma.CaseFileWhereInput {
  const { q } = filters;
  return {
    job: {
      AND: [
        jobScopeWhere(ctx),
        clientFilterWhere(ctx, filters.client),
        q
          ? {
              OR: [
                { displayId: like(q) },
                { title: like(q) },
                { caseFile: { displayId: like(q) } },
                ...endClientMatch(ctx, q),
              ],
            }
          : {},
      ],
    },
  };
}

export const caseFilesOrder: Prisma.CaseFileOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];

/** Folder counts and last activity of the given case files (relation _count would group all folders). */
export async function caseFileStats(rows: { id: string; job: { updatedAt: Date } }[]) {
  const counts = rows.length
    ? await prisma.caseFolder.groupBy({
        by: ["caseFileId"],
        where: { caseFileId: { in: rows.map((r) => r.id) } },
        _count: { _all: true },
        _max: { createdAt: true },
      })
    : [];
  const byId = new Map(counts.map((c) => [c.caseFileId, c]));
  return (row: { id: string; job: { updatedAt: Date } }) => {
    const stats = byId.get(row.id);
    const newestFolder = stats?._max.createdAt;
    // Last activity: the newest application folder, or the last edit to the job, whichever is later.
    const lastActivityAt = newestFolder && newestFolder > row.job.updatedAt ? newestFolder : row.job.updatedAt;
    return { folders: stats?._count._all ?? 0, lastActivityAt };
  };
}

/** All case files the user can access (one per job), newest first. The client comes from the job. */
export async function listCaseFiles(ctx: StaffContext, filters: CaseFileListFilters, page: number, pageSize = 48) {
  const where = caseFilesWhere(ctx, filters);
  const [total, rows] = await Promise.all([
    prisma.caseFile.count({ where }),
    prisma.caseFile.findMany({
      where,
      orderBy: caseFilesOrder,
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        displayId: true,
        createdAt: true,
        job: { select: { displayId: true, title: true, status: true, updatedAt: true, createdBy: personName, client: jobClientSelect, endClient: true } },
      },
    }),
  ]);
  const stats = await caseFileStats(rows);
  const caseFiles = rows.map((r) => {
    const { folders, lastActivityAt } = stats(r);
    return { ...r, job: { ...r.job, client: visibleClient(ctx, r.job.client), endClient: visibleEndClient(ctx, r.job.endClient) }, lastActivityAt, _count: { folders } };
  });
  return { total, caseFiles };
}

/** One application folder (and its documents) inside a job's case file. */
export async function getCaseFolder(ctx: StaffContext, jobDisplayId: string, applicationDisplayId: string) {
  return prisma.caseFolder.findFirst({
    where: {
      application: { displayId: applicationDisplayId.toUpperCase() },
      caseFile: { job: { AND: [{ displayId: jobDisplayId.toUpperCase() }, jobScopeWhere(ctx)] } },
    },
    include: {
      caseFile: { select: { displayId: true, job: { select: { displayId: true, title: true } } } },
      application: {
        select: {
          displayId: true,
          status: true,
          appliedAt: true,
          updatedAt: true,
          candidate: { select: { displayId: true, firstName: true, lastName: true } },
        },
      },
      documents: {
        where: { status: "ACTIVE" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          type: true,
          fileName: true,
          sizeBytes: true,
          mimeType: true,
          createdAt: true,
          uploadedBy: personName,
        },
      },
    },
  });
}
