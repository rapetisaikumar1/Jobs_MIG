import "server-only";
import { prisma } from "@/lib/prisma";
import { AppError, ForbiddenError } from "@/lib/action-result";
import {
  APPLICATION_STATUS_LABELS,
  COMPENSATION_TYPE_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  JOB_STATUS_LABELS,
  WORK_ARRANGEMENT_LABELS,
} from "@/config/options";
import { formatJobPlace, formatLocation, formatRegionNames, jobStates } from "@/config/locations";
import { decimalToNumber, formatExperienceRange, formatPhone, fullName } from "@/lib/format";
import type { SearchParams } from "@/lib/pagination";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS as P } from "@/modules/access-control/permissions";
import { applicationScopeWhere, jobScopeWhere } from "@/modules/access-control/scope";
import { applicationsOrder, applicationsWhere, parseApplicationFilters } from "@/modules/applications/queries";
import { parseSnapshot } from "@/modules/candidates/snapshot";
import { caseFilesOrder, caseFilesWhere, caseFileStats, parseCaseFileFilters } from "@/modules/case-files/queries";
import { adminJobsOrder, adminJobsWhere, jobClientSelect, parseAdminJobFilters } from "@/modules/jobs/queries";
import { canExport, EXPORT_SCOPES, EXPORTS, hasFilters, type ExportFormat, type ExportModule, type ExportScope } from "@/modules/export/catalog";
import { csvWriter, xlsxWriter, type Column } from "@/modules/export/spreadsheet";

// Exports contain exactly what the module's list would show over all its pages: the same scope
// and filter query (xxxWhere), and only fields the module's pages show to the same user.

/** Stops before the platform would (see maxDuration), so the user and the audit logs get a reason. */
const TIME_LIMIT_MS = 50_000;

/** More than this is refused with a message, never cut short silently. */
export const EXPORT_LIMIT = 100_000;
const BATCH = 1_000;

type Source = { name: string } | null;
/** Source and end client are only for people who may view sources: for others the columns don't exist. */
function sourceColumns<Row>(ctx: StaffContext, job: (row: Row) => { client: Source; endClient: string | null }): Column<Row>[] {
  if (!ctx.can(P.CLIENT_VIEW)) return [];
  return [
    { header: "Source", type: "text", width: 26, value: (r) => job(r).client?.name },
    { header: "End Client", type: "text", width: 26, value: (r) => job(r).endClient },
  ];
}

const personName = { select: { firstName: true, lastName: true } } as const;
const sorted = (names: string[]) => names.sort((a, b) => a.localeCompare(b)).join(", ");

/** Starts with the area code where possible: a leading "+" is read as a formula by spreadsheets. */
const phoneText = (phone: string | null) => (phone ? formatPhone(phone).replace(/^\+1 (?=\()/, "") : null);

type Loader<Row> = { ids: () => Promise<string[]>; rows: (ids: string[]) => Promise<(Row & { id: string })[]>; columns: Column<Row>[] };

// ----- Jobs -----

function jobRows(ctx: StaffContext, ids: string[]) {
  return prisma.job.findMany({
    where: { AND: [{ id: { in: ids } }, jobScopeWhere(ctx)] },
    select: {
      id: true, displayId: true, title: true, status: true, city: true, state: true, states: true, country: true, workArrangement: true, employmentType: true,
      minExperience: true, maxExperience: true, education: true, compensationMin: true, compensationMax: true, currency: true, compensationType: true, salaryPublic: true,
      applicationDeadline: true, publishedAt: true, closedAt: true, createdAt: true, updatedAt: true, createdBy: personName, client: jobClientSelect, endClient: true,
      caseFile: { select: { displayId: true } }, skills: { select: { type: true, skill: { select: { name: true } } } },
    },
  });
}

function jobsLoader(ctx: StaffContext, where: ReturnType<typeof adminJobsWhere>): Loader<Awaited<ReturnType<typeof jobRows>>[number] & { applications: number }> {
  const skills = (type: "REQUIRED" | "PREFERRED") => (r: { skills: { type: string; skill: { name: string } }[] }) => sorted(r.skills.filter((s) => s.type === type).map((s) => s.skill.name));
  const paid = (r: { compensationMin: unknown; compensationMax: unknown }) => r.compensationMin !== null || r.compensationMax !== null;
  return {
    ids: async () => (await prisma.job.findMany({ where, orderBy: adminJobsOrder, select: { id: true }, take: EXPORT_LIMIT + 1 })).map((r) => r.id),
    rows: async (ids) => {
      const [rows, counts] = await Promise.all([jobRows(ctx, ids), prisma.application.groupBy({ by: ["jobId"], where: { jobId: { in: ids } }, _count: { _all: true } })]);
      const byJob = new Map(counts.map((c) => [c.jobId, c._count._all]));
      return rows.map((r) => ({ ...r, applications: byJob.get(r.id) ?? 0 }));
    },
    columns: [
      { header: "Job ID", type: "text", width: 17, value: (r) => r.displayId },
      { header: "Job Title", type: "text", width: 34, value: (r) => r.title },
      ...sourceColumns(ctx, (r: { client: Source; endClient: string | null }) => r),
      { header: "Location", type: "text", width: 34, value: (r) => formatJobPlace(r) },
      // "Location" shortens jobs open in many states; this has them all.
      { header: "States / Provinces", type: "text", width: 26, value: (r) => (r.workArrangement === "REMOTE" ? null : formatRegionNames(r.country, jobStates(r))) },
      { header: "Job Status", type: "text", width: 12, value: (r) => JOB_STATUS_LABELS[r.status] },
      { header: "Employment Type", type: "text", width: 19, value: (r) => EMPLOYMENT_TYPE_LABELS[r.employmentType] },
      { header: "Work Mode", type: "text", width: 12, value: (r) => WORK_ARRANGEMENT_LABELS[r.workArrangement] },
      { header: "Experience", type: "text", width: 16, value: (r) => formatExperienceRange(r.minExperience, r.maxExperience) },
      { header: "Salary Minimum", type: "number", width: 16, value: (r) => decimalToNumber(r.compensationMin) },
      { header: "Salary Maximum", type: "number", width: 16, value: (r) => decimalToNumber(r.compensationMax) },
      { header: "Salary Currency", type: "text", width: 16, value: (r) => (paid(r) ? r.currency : null) },
      { header: "Salary Type", type: "text", width: 15, value: (r) => (paid(r) ? COMPENSATION_TYPE_LABELS[r.compensationType] : null) },
      { header: "Salary Shown Publicly", type: "text", width: 21, value: (r) => (paid(r) ? (r.salaryPublic ? "Yes" : "No") : null) },
      { header: "Required Skills", type: "text", width: 34, value: skills("REQUIRED") },
      { header: "Preferred Skills", type: "text", width: 34, value: skills("PREFERRED") },
      { header: "Education", type: "text", width: 34, value: (r) => r.education },
      { header: "Applications", type: "number", width: 13, value: (r) => r.applications },
      { header: "Case File ID", type: "text", width: 16, value: (r) => r.caseFile?.displayId },
      { header: "Application Deadline", type: "calendar", width: 20, value: (r) => r.applicationDeadline },
      { header: "Posted Date", type: "date", width: 13, value: (r) => r.publishedAt },
      { header: "Closed Date", type: "date", width: 13, value: (r) => r.closedAt },
      { header: "Created Date", type: "date", width: 13, value: (r) => r.createdAt },
      { header: "Created By", type: "text", width: 22, value: (r) => fullName(r.createdBy) },
    ],
  };
}

// ----- Case files -----

function caseFileRows(ctx: StaffContext, ids: string[]) {
  return prisma.caseFile.findMany({
    where: { id: { in: ids }, job: jobScopeWhere(ctx) },
    select: { id: true, displayId: true, createdAt: true, job: { select: { displayId: true, title: true, status: true, updatedAt: true, createdBy: personName, client: jobClientSelect, endClient: true } } },
  });
}

function caseFilesLoader(ctx: StaffContext, where: ReturnType<typeof caseFilesWhere>): Loader<Awaited<ReturnType<typeof caseFileRows>>[number] & { folders: number; lastActivityAt: Date }> {
  return {
    ids: async () => (await prisma.caseFile.findMany({ where, orderBy: caseFilesOrder, select: { id: true }, take: EXPORT_LIMIT + 1 })).map((r) => r.id),
    rows: async (ids) => {
      const rows = await caseFileRows(ctx, ids);
      const stats = await caseFileStats(rows);
      return rows.map((r) => ({ ...r, ...stats(r) }));
    },
    columns: [
      { header: "Case File ID", type: "text", width: 16, value: (r) => r.displayId },
      // A case file is named after its job, as in the list.
      { header: "Case File Name", type: "text", width: 34, value: (r) => r.job.title },
      { header: "Job ID", type: "text", width: 17, value: (r) => r.job.displayId },
      { header: "Job Title", type: "text", width: 34, value: (r) => r.job.title },
      ...sourceColumns(ctx, (r: { job: { client: Source; endClient: string | null } }) => r.job),
      { header: "Job Status", type: "text", width: 12, value: (r) => JOB_STATUS_LABELS[r.job.status] },
      { header: "Application Folders", type: "number", width: 19, value: (r) => r.folders },
      { header: "Created Date", type: "date", width: 13, value: (r) => r.createdAt },
      { header: "Last Activity", type: "datetime", width: 18, value: (r) => r.lastActivityAt },
      { header: "Created By", type: "text", width: 22, value: (r) => fullName(r.job.createdBy) },
    ],
  };
}

// ----- Applications -----

function applicationRows(ctx: StaffContext, ids: string[]) {
  return prisma.application.findMany({
    where: { AND: [{ id: { in: ids } }, applicationScopeWhere(ctx)] },
    select: {
      id: true, displayId: true, status: true, appliedAt: true, updatedAt: true, relevantExperienceYears: true, availability: true, candidateSnapshot: true,
      candidate: { select: { displayId: true, firstName: true, lastName: true, email: true, phone: true, city: true, state: true, country: true } },
      // Job ID, title, source, end client and case file only: an assigned application may be on a job outside the user's scope.
      job: { select: { displayId: true, title: true, client: jobClientSelect, endClient: true, caseFile: { select: { displayId: true } } } },
      folder: { select: { displayId: true } },
    },
  });
}

function applicationsLoader(ctx: StaffContext, where: Awaited<ReturnType<typeof applicationsWhere>>): Loader<Awaited<ReturnType<typeof applicationRows>>[number]> {
  return {
    ids: async () => (await prisma.application.findMany({ where, orderBy: applicationsOrder, select: { id: true }, take: EXPORT_LIMIT + 1 })).map((r) => r.id),
    rows: (ids) => applicationRows(ctx, ids),
    columns: [
      { header: "Application ID", type: "text", width: 17, value: (r) => r.displayId },
      { header: "Candidate Name", type: "text", width: 26, value: (r) => fullName(r.candidate) },
      { header: "Candidate ID", type: "text", width: 17, value: (r) => r.candidate.displayId },
      { header: "Candidate Email", type: "text", width: 30, value: (r) => r.candidate.email },
      { header: "Candidate Phone", type: "text", width: 20, value: (r) => phoneText(r.candidate.phone) },
      { header: "Candidate Location", type: "text", width: 34, value: (r) => formatLocation(r.candidate.city, r.candidate.state, r.candidate.country) },
      // As submitted with the application, like the application page.
      { header: "Professional Title", type: "text", width: 28, value: (r) => parseSnapshot(r.candidateSnapshot)?.professionalTitle },
      { header: "Total Experience (Years)", type: "number", width: 23, value: (r) => parseSnapshot(r.candidateSnapshot)?.totalExperienceYears },
      { header: "Relevant Experience (Years)", type: "number", width: 26, value: (r) => r.relevantExperienceYears },
      { header: "Availability", type: "text", width: 20, value: (r) => r.availability },
      { header: "Job ID", type: "text", width: 17, value: (r) => r.job.displayId },
      { header: "Job Title", type: "text", width: 34, value: (r) => r.job.title },
      ...sourceColumns(ctx, (r: { job: { client: Source; endClient: string | null } }) => r.job),
      { header: "Case File ID", type: "text", width: 16, value: (r) => r.job.caseFile?.displayId },
      { header: "Application Folder ID", type: "text", width: 20, value: (r) => r.folder?.displayId },
      { header: "Application Status", type: "text", width: 20, value: (r) => APPLICATION_STATUS_LABELS[r.status] },
      { header: "Applied Date", type: "date", width: 13, value: (r) => r.appliedAt },
      { header: "Last Updated", type: "datetime", width: 18, value: (r) => r.updatedAt },
    ],
  };
}

// ----- Export -----

export type ExportRequest = { module: ExportModule; format: ExportFormat; scope: ExportScope; params: SearchParams };
export type ExportResult = { chunks: Uint8Array[]; count: number; scopeText: string };

/**
 * The scope as the audit logs describe it: "filtered results (search, status Open)". Search text is
 * left out: it can be a candidate's name or a source, and log entries can't be deleted.
 */
function describeScope(filters: { q?: string; status?: string; job?: string; client?: string }, module: ExportModule, scope: ExportScope): string {
  if (scope === "all") return EXPORT_SCOPES.all;
  const statuses: Record<string, string> = module === "applications" ? APPLICATION_STATUS_LABELS : JOB_STATUS_LABELS;
  const parts = [
    filters.q && "search",
    filters.job && (/^MIG-JOB-\d{1,12}$/i.test(filters.job) ? `job ${filters.job.toUpperCase()}` : "job"),
    filters.status && `status ${statuses[filters.status]}`,
    filters.client && (filters.client === "none" ? "no source" : "one source"),
  ].filter(Boolean);
  return `${EXPORT_SCOPES.filtered}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

/** A module's records, with their row type hidden: ids to export, and a file to write them to. */
type Exporter = { ids: () => Promise<string[]>; open: (format: ExportFormat, sheet: string, timeZone: string) => { write: (ids: string[]) => Promise<number>; finish: () => Promise<Uint8Array[]> } };

function exporter<Row>(loader: Loader<Row>): Exporter {
  return {
    ids: loader.ids,
    open(format, sheet, timeZone) {
      const writer = format === "csv" ? csvWriter(loader.columns, timeZone) : xlsxWriter(sheet, loader.columns, timeZone);
      return {
        async write(ids) {
          const byId = new Map((await loader.rows(ids)).map((r) => [r.id, r]));
          const rows = ids.map((id) => byId.get(id)).filter((r) => r !== undefined); // in the list's order
          await writer.write(rows);
          return rows.length;
        },
        finish: () => writer.finish(),
      };
    },
  };
}

async function prepare(ctx: StaffContext, { module, scope, params }: ExportRequest): Promise<{ exporter: Exporter; scopeText: string }> {
  // "All" is the list without filters; filters the user may not use are dropped by the parsers.
  const source = scope === "filtered" ? params : {};
  const text = (filters: Parameters<typeof describeScope>[0]) => describeScope(filters, module, hasFilters(module, filters) ? scope : "all");
  if (module === "jobs") {
    const filters = parseAdminJobFilters(ctx, source);
    return { exporter: exporter(jobsLoader(ctx, adminJobsWhere(ctx, filters))), scopeText: text(filters) };
  }
  if (module === "case-files") {
    const filters = parseCaseFileFilters(ctx, source);
    return { exporter: exporter(caseFilesLoader(ctx, caseFilesWhere(ctx, filters))), scopeText: text(filters) };
  }
  const filters = parseApplicationFilters(ctx, source);
  return { exporter: exporter(applicationsLoader(ctx, await applicationsWhere(ctx, filters))), scopeText: text(filters) };
}

/**
 * Builds the whole file before anything is sent, so a failure is reported as one (not as a cut-off
 * download) and the audit entry is written before the user has the data.
 */
export async function buildExport(ctx: StaffContext, request: ExportRequest, timeZone: string, signal?: AbortSignal): Promise<ExportResult> {
  const { module, format } = request;
  if (!canExport(module, ctx.can)) throw new ForbiddenError(`You do not have permission to export ${EXPORTS[module].many}.`);
  const { exporter: source, scopeText } = await prepare(ctx, request);

  // The ids are fixed first, so records added or changed meanwhile can't be repeated or skipped.
  const ids = await source.ids();
  if (!ids.length) throw new AppError(`There are no ${EXPORTS[module].many} to export.`);
  if (ids.length > EXPORT_LIMIT) {
    throw new AppError(`More than ${EXPORT_LIMIT.toLocaleString("en-US")} ${EXPORTS[module].many} match. Narrow the filters and export the filtered results.`);
  }

  const file = source.open(format, sheetName(module), timeZone);
  let count = 0;
  const deadline = Date.now() + TIME_LIMIT_MS;
  for (let i = 0; i < ids.length; i += BATCH) {
    if (signal?.aborted) throw new AppError("The export was cancelled.");
    if (Date.now() > deadline) throw new AppError("The export took too long. Narrow the filters and export the filtered results.");
    count += await file.write(ids.slice(i, i + BATCH));
  }
  if (!count) throw new AppError(`There are no ${EXPORTS[module].many} to export.`);
  return { chunks: await file.finish(), count, scopeText };
}

function sheetName(module: ExportModule): string {
  return EXPORTS[module].fileName.replace(/_Export$/, "").replace(/_/g, " ");
}
