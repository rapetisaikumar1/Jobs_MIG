import "server-only";
import { cache } from "react";
import type { Country, EmploymentType, JobStatus, Prisma, WorkArrangement } from "@prisma/client";
import { cutText, likeText } from "@/lib/utils";
import { prisma } from "@/lib/prisma";
import { cached } from "@/lib/ttl-cache";

/** Public job data is the same for every visitor: cache briefly, invalidated on job changes. */
export const PUBLIC_JOBS_CACHE = "public-jobs:";
const PUBLIC_TTL_MS = 30_000;
import { openDeadlineCutoff, skillSlug } from "@/lib/format";
import { pageArgs, param, type SearchParams } from "@/lib/pagination";
import { JOB_STATUS_LABELS } from "@/config/options";
import { parseLocationQuery } from "@/config/locations";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import { jobScopeWhere } from "@/modules/access-control/scope";
import { uuid } from "@/lib/validation";

// ----- Public portal -----

/** Fields safe for the public portal: no internal or recruiter details. */
export const publicJobSelect = {
  id: true,
  displayId: true,
  title: true,
  description: true,
  responsibilities: true,
  minExperience: true,
  maxExperience: true,
  education: true,
  country: true,
  state: true,
  states: true,
  city: true,
  workArrangement: true,
  employmentType: true,
  compensationMin: true,
  compensationMax: true,
  currency: true,
  compensationType: true,
  salaryPublic: true,
  applicationDeadline: true,
  status: true,
  publishedAt: true,
  skills: { select: { type: true, skill: { select: { name: true } } } },
} satisfies Prisma.JobSelect;

export type PublicJob = Prisma.JobGetPayload<{ select: typeof publicJobSelect }>;

/** What a job card shows: the public fields minus the long texts (description, responsibilities, education). */
const publicJobCardSelect = (({ description, responsibilities, education, ...rest }) => {
  void description; void responsibilities; void education;
  return rest;
})(publicJobSelect);
export type PublicJobCard = Prisma.JobGetPayload<{ select: typeof publicJobCardSelect }>;

/** Never send a hidden salary to the public portal (it would otherwise be serialized into the page payload). */
export function redactHiddenSalary<T extends Pick<PublicJob, "salaryPublic" | "compensationMin" | "compensationMax">>(job: T): T {
  return job.salaryPublic ? job : { ...job, compensationMin: null, compensationMax: null };
}

/** Open for applications: published and the deadline (if any) has not passed. */
export function openJobsWhere(now = new Date()): Prisma.JobWhereInput {
  return {
    status: "PUBLISHED",
    OR: [{ applicationDeadline: null }, { applicationDeadline: { gte: openDeadlineCutoff(now) } }],
  };
}

export type PublicJobFilters = {
  q?: string;
  location?: string;
  country?: Country;
  workArrangement?: WorkArrangement;
  employmentType?: EmploymentType;
  skills?: string[];
};

function locationWhere(location: string): Prisma.JobWhereInput {
  // "Remote" in the location box means remote jobs (they have no city or state).
  if (/^remote$/i.test(location.trim())) return { workArrangement: "REMOTE" };
  const { city, regions, regionOnly } = parseLocationQuery(location);
  // "states" lists every state the job is open in; "state" also matches rows saved by older
  // code that never filled "states".
  const inRegions: Prisma.JobWhereInput[] = regions.length ? [{ states: { hasSome: regions } }, { state: { in: regions } }] : [];
  const cityMatch: Prisma.JobWhereInput = { city: { contains: likeText(city ?? ""), mode: "insensitive" } };
  if (!city) return { OR: inRegions };
  if (regionOnly) {
    // "Austin, TX": the city in that region (or just the city when the region part is unknown).
    return inRegions.length ? { AND: [cityMatch, { OR: inRegions }] } : cityMatch;
  }
  return { OR: [cityMatch, ...inRegions] };
}

export function publicJobsWhere(filters: PublicJobFilters): Prisma.JobWhereInput {
  return {
    AND: [
      openJobsWhere(),
      filters.q
        ? {
            OR: [
              { title: { contains: likeText(filters.q), mode: "insensitive" } },
              { skills: { some: { skill: { name: { contains: likeText(filters.q), mode: "insensitive" } } } } },
            ],
          }
        : {},
      filters.location ? locationWhere(filters.location) : {},
      filters.country ? { country: filters.country } : {},
      filters.workArrangement ? { workArrangement: filters.workArrangement } : {},
      filters.employmentType ? { employmentType: filters.employmentType } : {},
      ...(filters.skills ?? []).map((s) => ({ skills: { some: { skill: { slug: skillSlug(s) } } } })),
    ],
  };
}

export async function listPublicJobs(filters: PublicJobFilters, page: number, pageSize = 15) {
  return cached(`${PUBLIC_JOBS_CACHE}list:${JSON.stringify([filters, page, pageSize])}`, PUBLIC_TTL_MS, () => loadPublicJobs(filters, page, pageSize));
}

async function loadPublicJobs(filters: PublicJobFilters, page: number, pageSize: number) {
  const where = publicJobsWhere(filters);
  const [total, jobs] = await Promise.all([
    prisma.job.count({ where }),
    prisma.job.findMany({
      where,
      orderBy: [{ publishedAt: "desc" }, { displayId: "desc" }],
      select: publicJobCardSelect,
      ...pageArgs(page, pageSize),
    }),
  ]);
  return { total, jobs: jobs.map(redactHiddenSalary) };
}

export async function listHomepageJobs() {
  return cached(`${PUBLIC_JOBS_CACHE}home`, PUBLIC_TTL_MS, loadHomepageJobs);
}

/** The most recently posted open jobs. */
async function loadHomepageJobs() {
  const recent = await prisma.job.findMany({
    where: openJobsWhere(),
    orderBy: [{ publishedAt: "desc" }, { displayId: "desc" }],
    take: 6,
    select: publicJobCardSelect,
  });
  return { recent: recent.map(redactHiddenSalary) };
}

/** Count of jobs open for applications (homepage headline). */
export async function countOpenJobs() {
  return cached(`${PUBLIC_JOBS_CACHE}count`, PUBLIC_TTL_MS, () => prisma.job.count({ where: openJobsWhere() }));
}

/** Search-as-you-type: only what the suggestion list shows. */
export async function suggestPublicJobs(filters: PublicJobFilters, take = 6) {
  return cached(`${PUBLIC_JOBS_CACHE}suggest:${JSON.stringify([filters, take])}`, PUBLIC_TTL_MS, () => loadSuggestions(filters, take));
}

async function loadSuggestions(filters: PublicJobFilters, take: number) {
  const where = publicJobsWhere(filters);
  const [total, jobs] = await Promise.all([
    prisma.job.count({ where }),
    prisma.job.findMany({
      where,
      orderBy: [{ publishedAt: "desc" }, { displayId: "desc" }],
      take,
      select: { displayId: true, title: true, city: true, state: true, states: true, country: true, workArrangement: true, employmentType: true },
    }),
  ]);
  return { total, jobs };
}

/**
 * Jobs that have been published (open or closed) are viewable publicly; drafts and archived jobs are not.
 * cache(): generateMetadata and the page both call this in the same request.
 */
export const getPublicJob = cache(async (displayId: string) =>
  cached(`${PUBLIC_JOBS_CACHE}job:${displayId.toUpperCase()}`, PUBLIC_TTL_MS, () => loadPublicJob(displayId)),
);

async function loadPublicJob(displayId: string) {
  const job = await prisma.job.findFirst({
    where: { displayId: displayId.toUpperCase(), status: { in: ["PUBLISHED", "CLOSED"] }, publishedAt: { not: null } },
    select: publicJobSelect,
  });
  return job && redactHiddenSalary(job);
}

export async function listSkillSuggestions(limit = 300) {
  const skills = await prisma.skill.findMany({ orderBy: { name: "asc" }, take: limit, select: { name: true } });
  return skills.map((s) => s.name);
}

// ----- Admin portal -----

/** Admin list filter by client: a client's id, or "none" for jobs without a client. */
export type ClientFilter = string;

/**
 * The "client" filter from a list page's URL. Undefined (no filter) when the value is not a
 * client id or "none", or when the user cannot view clients (client names are internal).
 */
export function parseClientFilter(ctx: StaffContext, value: string | undefined): ClientFilter | undefined {
  if (!value || !ctx.can(PERMISSIONS.CLIENT_VIEW)) return undefined;
  return value === "none" || uuid.safeParse(value).success ? value : undefined;
}

/** Jobs matching a client filter (also used through the job relation by case files and applications). */
export function clientFilterWhere(ctx: StaffContext, client: ClientFilter | undefined): Prisma.JobWhereInput {
  if (!client || !ctx.can(PERMISSIONS.CLIENT_VIEW)) return {};
  return { clientId: client === "none" ? null : client };
}

/** A job's client, only for staff who may view clients. */
export const jobClientSelect = { select: { id: true, name: true, isActive: true } } as const;
export type JobClient = { id: string; name: string; isActive: boolean };
export function visibleClient(ctx: StaffContext, client: JobClient | null | undefined): JobClient | null {
  return client && ctx.can(PERMISSIONS.CLIENT_VIEW) ? client : null;
}

/** A job's end client, only for staff who may view clients. */
export function visibleEndClient(ctx: StaffContext, endClient: string | null | undefined): string | null {
  return endClient && ctx.can(PERMISSIONS.CLIENT_VIEW) ? endClient : null;
}

/** Keyword match on the end client, for list searches; nothing for staff who may not see it. */
export function endClientMatch(ctx: StaffContext, q: string): Prisma.JobWhereInput[] {
  return ctx.can(PERMISSIONS.CLIENT_VIEW) ? [{ endClient: { contains: likeText(q), mode: "insensitive" } }] : [];
}

export type AdminJobFilters = { q?: string; status?: JobStatus; client?: ClientFilter };

/** The jobs list's filters from its URL (also used by the export). */
export function parseAdminJobFilters(ctx: StaffContext, params: SearchParams): AdminJobFilters {
  const status = param(params, "status");
  return {
    q: cutText(param(params, "q") ?? "", 200) || undefined,
    status: status && Object.hasOwn(JOB_STATUS_LABELS, status) ? (status as JobStatus) : undefined,
    client: parseClientFilter(ctx, param(params, "client")),
  };
}

/** Jobs in the user's scope that match the filters (the list and the export use the same query). */
export function adminJobsWhere(ctx: StaffContext, filters: AdminJobFilters): Prisma.JobWhereInput {
  return {
    AND: [
      jobScopeWhere(ctx),
      filters.status ? { status: filters.status } : {},
      clientFilterWhere(ctx, filters.client),
      filters.q
        ? {
            OR: [
              { displayId: { contains: likeText(filters.q), mode: "insensitive" } },
              { title: { contains: likeText(filters.q), mode: "insensitive" } },
              // Remote jobs have no city (older remote rows may still hold one: not matched).
              { city: { contains: likeText(filters.q), mode: "insensitive" }, workArrangement: { not: "REMOTE" } },
              ...endClientMatch(ctx, filters.q),
            ],
          }
        : {},
    ],
  };
}

export const adminJobsOrder: Prisma.JobOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];

export async function listAdminJobs(ctx: StaffContext, filters: AdminJobFilters, page: number) {
  const where = adminJobsWhere(ctx, filters);
  const [total, rows] = await Promise.all([
    prisma.job.count({ where }),
    prisma.job.findMany({
      where,
      orderBy: adminJobsOrder,
      ...pageArgs(page),
      select: {
        id: true,
        displayId: true,
        title: true,
        status: true,
        city: true,
        state: true,
        states: true,
        country: true,
        workArrangement: true,
        createdAt: true,
        publishedAt: true,
        caseFile: { select: { displayId: true } },
        client: jobClientSelect,
        endClient: true,
      },
    }),
  ]);
  // Application counts for this page only (relation _count would group all applications).
  const counts = await prisma.application.groupBy({
    by: ["jobId"],
    where: { jobId: { in: rows.map((j) => j.id) } },
    _count: { _all: true },
  });
  const byJob = new Map(counts.map((c) => [c.jobId, c._count._all]));
  const jobs = rows.map((j) => ({ ...j, client: visibleClient(ctx, j.client), endClient: visibleEndClient(ctx, j.endClient), _count: { applications: byJob.get(j.id) ?? 0 } }));
  return { total, jobs };
}

export async function getAdminJob(ctx: StaffContext, displayId: string) {
  const job = await prisma.job.findFirst({
    where: { AND: [{ displayId: displayId.toUpperCase() }, jobScopeWhere(ctx)] },
    // Retired columns (featured flag, job-level recruiter, internal notes) are left unread.
    omit: { isFeatured: true, assignedRecruiterId: true, internalNotes: true },
    include: {
      caseFile: true,
      skills: { include: { skill: true } },
      createdBy: { select: { firstName: true, lastName: true } },
      client: jobClientSelect,
    },
  });
  if (!job) return null;
  // Counted per job: a relation _count here groups the whole applications/folders tables.
  const [applications, folders] = await Promise.all([
    prisma.application.count({ where: { jobId: job.id } }),
    job.caseFile ? prisma.caseFolder.count({ where: { caseFileId: job.caseFile.id } }) : 0,
  ]);
  return {
    ...job,
    client: visibleClient(ctx, job.client),
    endClient: visibleEndClient(ctx, job.endClient),
    caseFile: job.caseFile ? { ...job.caseFile, _count: { folders } } : null,
    _count: { applications },
  };
}
