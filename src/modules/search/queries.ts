import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { likeText } from "@/lib/utils";
import { ForbiddenError } from "@/lib/action-result";
import { APPLICATION_STATUS_LABELS, DOCUMENT_TYPE_LABELS, JOB_STATUS_LABELS, WORK_ARRANGEMENT_LABELS } from "@/config/options";
import { formatJobPlace, formatLocation, matchRegions } from "@/config/locations";
import { formatFileSize, formatPhone, fullName, parseDateInput, skillSlug, zonedDayStart } from "@/lib/format";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS as P } from "@/modules/access-control/permissions";
import { applicationScopeWhere, jobScopeWhere } from "@/modules/access-control/scope";
import { STATUS_TONE } from "@/modules/applications/status";
import { parseSnapshot } from "@/modules/candidates/snapshot";
import { clientFilterWhere, jobClientSelect, visibleClient } from "@/modules/jobs/queries";
import {
  hasFilters,
  modulesForFilters,
  permittedModules,
  type SearchFilters,
  type SearchGroup,
  type SearchHit,
  type SearchModule,
  type SearchRequest,
} from "@/modules/search/filters";

// Global search. Every section's query is `AND: [<the module's own scope>, <keyword>, <filters>]`,
// with the scope taken from access-control/scope, so search can only narrow what the user's
// pages already show. Only fields those pages display are searched: a match on a hidden field
// would reveal it even if the field itself were never returned. In particular
// - a candidate's background comes from the snapshot submitted with an application the user can
//   open (that is what the application page shows), never from the live profile;
// - job attributes reached through an application apply only to jobs in the user's job scope
//   (an assigned application shows its job's ID, title, source and end client, nothing more).

const MAX_TOKENS = 6;
const ID_LIMIT = 1_000;
const SKILL_LIMIT = 20;
const RANK_LIMIT = 500;

function contains(value: string) {
  return { contains: likeText(value), mode: "insensitive" as const };
}

// ----- Keywords -----

type Token = {
  text: string;
  like: ReturnType<typeof contains>;
  /** Digits, when the word could be (part of) a phone number. */
  phone: string | null;
  regions: string[];
};

function phoneDigits(value: string): string | null {
  if (!/^[\d\s()+.-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 ? digits : null;
}

type Search = {
  ctx: StaffContext;
  tz: string;
  filters: SearchFilters;
  tokens: Token[];
  /** The query as a whole, when all of it is a phone number, "(416) 555-0100", or a place, "New Jersey". */
  phone: string | null;
  regions: string[];
  canViewSources: boolean;
  memo: Map<string, Promise<unknown>>;
};

function createSearch(ctx: StaffContext, q: string, filters: SearchFilters, tz: string): Search {
  const words = [...new Set(q.toLowerCase().split(/[\s,]+/).filter(Boolean))].slice(0, MAX_TOKENS);
  return {
    ctx,
    tz,
    filters,
    tokens: words.map((text) => ({
      text,
      like: contains(text),
      phone: phoneDigits(text),
      // Region names from 4 letters, so "on" or "in" in a phrase is not read as a place.
      regions: text.length >= 4 ? matchRegions(text) : [],
    })),
    phone: phoneDigits(q),
    regions: q.length >= 4 ? matchRegions(q) : [],
    canViewSources: ctx.can(P.CLIENT_VIEW),
    memo: new Map(),
  };
}

function once<T>(s: Search, key: string, load: () => Promise<T>): Promise<T> {
  if (!s.memo.has(key)) s.memo.set(key, load());
  return s.memo.get(key) as Promise<T>;
}

/** Every word must match some field; or the whole query is a phone number or place that matches. */
async function keywordWhere<W extends object>(
  s: Search,
  token: (t: Token) => W[] | Promise<W[]>,
  whole: { phone?: (digits: string) => W; regions?: (codes: string[]) => W } = {},
): Promise<object> {
  if (!s.tokens.length) return {};
  const words = { AND: await Promise.all(s.tokens.map(async (t) => ({ OR: await token(t) }))) };
  const or: object[] = [words];
  if (s.phone && whole.phone) or.push(whole.phone(s.phone));
  if (s.regions.length && whole.regions) or.push(whole.regions(s.regions));
  return { OR: or };
}

/** Names in the skill catalogue matching a word (closest first), as stored in application snapshots. */
function skillNames(s: Search, t: Token): Promise<string[]> {
  return once(s, `skills:${t.text}`, async () => {
    const rows = await prisma.skill.findMany({ where: { name: t.like }, select: { name: true }, orderBy: { name: "asc" }, take: 1_000 });
    return rows.map((r) => r.name).sort((a, b) => a.length - b.length).slice(0, SKILL_LIMIT);
  });
}

const snapshot = (path: string, filter: object): Prisma.ApplicationWhereInput => ({ candidateSnapshot: { path: [path], ...filter } as Prisma.JsonFilter });

const snapshotSkill = (name: string): Prisma.ApplicationWhereInput[] => [
  snapshot("primarySkills", { array_contains: [name] }),
  snapshot("secondarySkills", { array_contains: [name] }),
];

/** Background submitted with the application: titles, employer and skills. */
async function snapshotToken(s: Search, t: Token): Promise<Prisma.ApplicationWhereInput[]> {
  const text = { string_contains: t.like.contains, mode: "insensitive" };
  return [
    snapshot("professionalTitle", text),
    snapshot("currentTitle", text),
    snapshot("currentEmployer", text),
    ...(await skillNames(s, t)).flatMap(snapshotSkill),
  ];
}

/** Current candidate details shown on the application page. */
function candidateToken(t: Token): Prisma.CandidateProfileWhereInput[] {
  return [
    { firstName: t.like },
    { lastName: t.like },
    { email: t.like },
    { displayId: t.like },
    { city: t.like },
    ...(t.regions.length ? [{ state: { in: t.regions } }] : []),
    ...(t.phone ? [{ phone: { contains: t.phone } }] : []),
  ];
}

/**
 * Applications whose candidate or job matches. Looked up as ID lists first (the columns are
 * trigram-indexed; an OR across joined tables can't use those indexes), falling back to a join
 * when a word matches too many rows.
 */
async function applicationToken(s: Search, t: Token): Promise<Prisma.ApplicationWhereInput[]> {
  const candidate: Prisma.CandidateProfileWhereInput = { OR: candidateToken(t) };
  const job: Prisma.JobWhereInput = {
    OR: [{ title: t.like }, { displayId: t.like }, { caseFile: { displayId: t.like } }, ...(s.canViewSources ? [{ client: { name: t.like } }, { endClient: t.like }] : [])],
  };
  const [candidates, jobs, background] = await Promise.all([
    once(s, `candidates:${t.text}`, () => prisma.candidateProfile.findMany({ where: candidate, select: { id: true }, take: ID_LIMIT + 1 })),
    once(s, `jobs:${t.text}`, () => prisma.job.findMany({ where: job, select: { id: true }, take: ID_LIMIT + 1 })),
    snapshotToken(s, t),
  ]);
  return [
    { displayId: t.like },
    { folder: { displayId: t.like } },
    candidates.length > ID_LIMIT ? { candidate } : { candidateId: { in: candidates.map((c) => c.id) } },
    jobs.length > ID_LIMIT ? { job } : { jobId: { in: jobs.map((j) => j.id) } },
    ...background,
  ];
}

/** Jobs open in a state. Only "states" is shown; "state" covers rows saved before it existed. */
const jobInRegions = (codes: string[]): Prisma.JobWhereInput => ({
  OR: [{ states: { hasSome: codes } }, { states: { isEmpty: true }, state: { in: codes } }],
  // Remote jobs have no city or state (older remote rows may still hold one: not matched).
  workArrangement: { not: "REMOTE" },
});

function jobToken(s: Search, t: Token): Prisma.JobWhereInput[] {
  const arrangement = (Object.keys(WORK_ARRANGEMENT_LABELS) as (keyof typeof WORK_ARRANGEMENT_LABELS)[]).find(
    (a) => a.toLowerCase() === t.text.replace("-", ""),
  );
  return [
    { title: t.like },
    { displayId: t.like },
    { caseFile: { displayId: t.like } },
    { skills: { some: { skill: { name: t.like } } } },
    { description: t.like },
    { responsibilities: t.like },
    { city: t.like, workArrangement: { not: "REMOTE" } },
    ...(t.regions.length ? [jobInRegions(t.regions)] : []),
    ...(arrangement ? [{ workArrangement: arrangement }] : []),
    ...(s.canViewSources ? [{ client: { name: t.like } }, { endClient: t.like }] : []),
  ];
}

// ----- Filters -----

function dateRange(s: Search): { gte?: Date; lt?: Date } | undefined {
  const { from, to } = s.filters;
  if (!from && !to) return undefined;
  return { ...(from ? { gte: zonedDayStart(from, s.tz) } : {}), ...(to ? { lt: zonedDayStart(to, s.tz, 1) } : {}) };
}

function skillList(s: Search): string[] {
  return s.filters.skills?.split(",") ?? [];
}

/** Job attributes shown only on pages limited to the job scope. */
function jobAttributeFilters(f: SearchFilters): Prisma.JobWhereInput[] {
  const and: Prisma.JobWhereInput[] = [];
  if (f.jobStatus) and.push({ status: f.jobStatus as Prisma.JobWhereInput["status"] });
  if (f.arrangement) and.push({ workArrangement: f.arrangement as Prisma.JobWhereInput["workArrangement"] });
  if (f.employment) and.push({ employmentType: f.employment as Prisma.JobWhereInput["employmentType"] });
  if (f.createdBy) and.push({ createdById: f.createdBy });
  if (f.experience) {
    const years = Number(f.experience);
    and.push(
      { OR: [{ minExperience: { not: null } }, { maxExperience: { not: null } }] },
      { OR: [{ minExperience: null }, { minExperience: { lte: years } }] },
      { OR: [{ maxExperience: null }, { maxExperience: { gte: years } }] },
    );
  }
  if (f.deadlineFrom) and.push({ applicationDeadline: { gte: parseDateInput(f.deadlineFrom)! } });
  if (f.deadlineTo) and.push({ applicationDeadline: { lte: parseDateInput(f.deadlineTo)! } });
  return and;
}

/** Job ID, source and end client: shown with every application, as well as on the job. */
function jobIdentityFilters(s: Search): Prisma.JobWhereInput[] {
  const and: Prisma.JobWhereInput[] = [];
  if (s.filters.job) and.push({ displayId: s.filters.job });
  if (s.filters.source) and.push(clientFilterWhere(s.ctx, s.filters.source));
  if (s.filters.endClient && s.canViewSources) and.push({ endClient: contains(s.filters.endClient) });
  return and;
}

/** Jobs matching the filters, for sections about the job itself. Includes the scope. */
function scopedJobWhere(s: Search): Prisma.JobWhereInput[] {
  const f = s.filters;
  const and = [jobScopeWhere(s.ctx), ...jobIdentityFilters(s), ...jobAttributeFilters(f)];
  if (f.country) and.push({ country: f.country as Prisma.JobWhereInput["country"] });
  if (f.state) and.push(jobInRegions([f.state]));
  if (f.city) and.push({ city: contains(f.city), workArrangement: { not: "REMOTE" } });
  for (const skill of skillList(s)) and.push({ skills: { some: { skill: { slug: skillSlug(skill) } } } });
  return and;
}

/** Applications matching the filters (apart from dates). Includes the scope. */
async function scopedApplicationWhere(s: Search): Promise<Prisma.ApplicationWhereInput[]> {
  const { ctx, filters: f } = s;
  const and: Prisma.ApplicationWhereInput[] = [applicationScopeWhere(ctx)];
  for (const job of jobIdentityFilters(s)) and.push({ job });
  const attributes = jobAttributeFilters(f);
  if (attributes.length) and.push({ job: { AND: [jobScopeWhere(ctx), ...attributes] } });
  if (f.appStatus) and.push({ status: f.appStatus as Prisma.ApplicationWhereInput["status"] });

  if (f.country) and.push({ candidate: { country: f.country as Prisma.CandidateProfileWhereInput["country"] } });
  if (f.state) and.push({ candidate: { state: f.state } });
  if (f.city) and.push({ candidate: { city: contains(f.city) } });

  if (f.expMin) and.push(snapshot("totalExperienceYears", { gte: Number(f.expMin) }));
  if (f.expMax) and.push(snapshot("totalExperienceYears", { lte: Number(f.expMax) }));
  if (f.qualification) and.push(snapshot("highestQualification", { equals: f.qualification }));
  if (f.workAuth) and.push(snapshot("workAuthStatus", { equals: f.workAuth }));
  if (f.notice) and.push(snapshot("noticePeriodDays", { lte: Number(f.notice) }));
  if (f.prefArrangement) and.push(snapshot("preferredWorkArrangements", { array_contains: [f.prefArrangement] }));
  if (f.prefEmployment) and.push(snapshot("preferredEmploymentTypes", { array_contains: [f.prefEmployment] }));
  const skills = skillList(s);
  if (skills.length) {
    const rows = await once(s, "filter-skills", () =>
      prisma.skill.findMany({ where: { slug: { in: skills.map(skillSlug) } }, select: { name: true, slug: true } }),
    );
    for (const skill of skills) {
      const name = rows.find((r) => r.slug === skillSlug(skill))?.name;
      and.push(name ? { OR: snapshotSkill(name) } : { id: { in: [] } }); // unknown skill: nothing has it
    }
  }
  return and;
}

// ----- Sections -----

type Page = { skip: number; take: number };
type Section = { count: () => Promise<number>; find: (page: Page) => Promise<SearchHit[]> };

const JOB_TONE = { DRAFT: "muted", PUBLISHED: "success", CLOSED: "neutral", ARCHIVED: "muted" } as const;
const jobBadge = (status: keyof typeof JOB_TONE) => ({ label: JOB_STATUS_LABELS[status], tone: JOB_TONE[status] });
const applicationBadge = (status: keyof typeof STATUS_TONE) => ({ label: APPLICATION_STATUS_LABELS[status], tone: STATUS_TONE[status] });
const present = (parts: (string | null | undefined | false)[]): string[] => parts.filter((p): p is string => !!p);

const endClientDetail = (s: Search, job: { endClient: string | null }) => job.endClient && s.canViewSources && `End client: ${job.endClient}`;

async function jobsSection(s: Search): Promise<Section> {
  const range = dateRange(s);
  const where: Prisma.JobWhereInput = {
    AND: [...scopedJobWhere(s), range ? { createdAt: range } : {}, await keywordWhere(s, (t) => jobToken(s, t), { regions: jobInRegions })],
  };
  const orderBy: Prisma.JobOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];
  return {
    count: () => prisma.job.count({ where }),
    async find(page) {
      // Descriptions are searched too, so put jobs whose ID, title or skills match first
      // (newest first within each; broad searches stay newest first).
      let paging: { where: Prisma.JobWhereInput } & Partial<Page> = { where, ...page };
      let order: string[] | null = null;
      if (s.tokens.length) {
        const rows = await prisma.job.findMany({ where, orderBy, take: RANK_LIMIT + 1, select: { id: true, title: true, displayId: true, skills: { select: { skill: { select: { name: true } } } } } });
        if (rows.length <= RANK_LIMIT) {
          const rank = (r: (typeof rows)[number]) => {
            const title = `${r.displayId} ${r.title}`.toLowerCase();
            const withSkills = `${title} ${r.skills.map((k) => k.skill.name).join(" ")}`.toLowerCase();
            if (s.tokens.every((t) => title.includes(t.text))) return 0;
            return s.tokens.every((t) => withSkills.includes(t.text)) ? 1 : 2;
          };
          order = rows.map((r) => ({ id: r.id, rank: rank(r) })).sort((a, b) => a.rank - b.rank).slice(page.skip, page.skip + page.take).map((r) => r.id);
          paging = { where: { AND: [where, { id: { in: order } }] } };
        }
      }
      const jobs = await prisma.job.findMany({
        ...paging,
        orderBy,
        select: { id: true, displayId: true, title: true, status: true, city: true, state: true, states: true, country: true, workArrangement: true, createdAt: true, client: jobClientSelect, endClient: true },
      });
      if (order) jobs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      return jobs.map((j) => ({
        id: j.id,
        href: `/admin/jobs/${j.displayId}`,
        title: j.title,
        details: present([j.displayId, WORK_ARRANGEMENT_LABELS[j.workArrangement], formatJobPlace(j), visibleClient(s.ctx, j.client)?.name, endClientDetail(s, j)]),
        badge: jobBadge(j.status),
        date: j.createdAt.toISOString(),
      }));
    },
  };
}

async function candidatesSection(s: Search): Promise<Section> {
  const range = dateRange(s);
  const scope = applicationScopeWhere(s.ctx);
  const matching: Prisma.ApplicationWhereInput = { AND: [...(await scopedApplicationWhere(s)), range ? { appliedAt: range } : {}] };
  const where: Prisma.CandidateProfileWhereInput = {
    AND: [
      { applications: { some: matching } },
      await keywordWhere<Prisma.CandidateProfileWhereInput>(
        s,
        async (t) => [...candidateToken(t), { applications: { some: { AND: [scope, { OR: await snapshotToken(s, t) }] } } }],
        { phone: (digits) => ({ phone: { contains: digits } }), regions: (codes) => ({ state: { in: codes } }) },
      ),
    ],
  };
  return {
    count: () => prisma.candidateProfile.count({ where }),
    async find(page) {
      const rows = await prisma.candidateProfile.findMany({
        where,
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
        ...page,
        select: { id: true, displayId: true, firstName: true, lastName: true, email: true, phone: true, city: true, state: true, country: true },
      });
      // Only applications the viewer can open, newest first: the candidate opens there.
      const applications = await prisma.application.findMany({
        where: { AND: [scope, { candidateId: { in: rows.map((r) => r.id) } }] },
        orderBy: [{ appliedAt: "desc" }, { id: "desc" }],
        select: { id: true, displayId: true, candidateId: true, candidateSnapshot: true, appliedAt: true },
      });
      // Title and date come from the newest application that has what the filters asked for.
      const matches = hasFilters(s.filters)
        ? new Set((await prisma.application.findMany({ where: { AND: [matching, { candidateId: { in: rows.map((r) => r.id) } }] }, select: { id: true } })).map((a) => a.id))
        : null;
      return rows.map((c) => {
        const own = applications.filter((a) => a.candidateId === c.id);
        const latest = own.find((a) => !matches || matches.has(a.id)) ?? own[0];
        return {
          id: c.id,
          href: own.length === 1 ? `/admin/applications/${latest.displayId}` : `/admin/applications?${new URLSearchParams({ q: c.email })}`,
          title: fullName(c),
          details: present([
            c.displayId,
            parseSnapshot(latest?.candidateSnapshot)?.professionalTitle,
            c.email,
            c.phone && formatPhone(c.phone),
            formatLocation(c.city, c.state, c.country),
            own.length > 1 && `${own.length} applications`,
          ]),
          date: latest?.appliedAt.toISOString(),
        };
      });
    },
  };
}

async function applicationsSection(s: Search): Promise<Section> {
  const range = dateRange(s);
  const where: Prisma.ApplicationWhereInput = {
    AND: [
      ...(await scopedApplicationWhere(s)),
      range ? { appliedAt: range } : {},
      await keywordWhere<Prisma.ApplicationWhereInput>(s, (t) => applicationToken(s, t), {
        phone: (digits) => ({ candidate: { phone: { contains: digits } } }),
        regions: (codes) => ({ candidate: { state: { in: codes } } }),
      }),
    ],
  };
  return {
    count: () => prisma.application.count({ where }),
    async find(page) {
      const rows = await prisma.application.findMany({
        where,
        orderBy: [{ appliedAt: "desc" }, { id: "desc" }],
        ...page,
        select: {
          id: true, displayId: true, status: true, appliedAt: true,
          candidate: { select: { firstName: true, lastName: true } },
          job: { select: { displayId: true, title: true, client: jobClientSelect, endClient: true } },
        },
      });
      return rows.map((a) => ({
        id: a.id,
        href: `/admin/applications/${a.displayId}`,
        title: fullName(a.candidate),
        details: present([a.displayId, a.job.title, a.job.displayId, visibleClient(s.ctx, a.job.client)?.name, endClientDetail(s, a.job)]),
        badge: applicationBadge(a.status),
        date: a.appliedAt.toISOString(),
      }));
    },
  };
}

async function caseFilesSection(s: Search): Promise<Section> {
  const own = (t: Token): Prisma.CaseFileWhereInput[] => [
    { displayId: t.like },
    { job: { title: t.like } },
    { job: { displayId: t.like } },
    ...(s.canViewSources ? [{ job: { client: { name: t.like } } }, { job: { endClient: t.like } }] : []),
  ];
  // What its application folders show: folder and application IDs and the candidate's name.
  const folder = (t: Token): Prisma.CaseFolderWhereInput[] => [
    { displayId: t.like },
    { application: { displayId: t.like } },
    { application: { candidate: { OR: [{ firstName: t.like }, { lastName: t.like }] } } },
  ];
  const range = dateRange(s);
  const where: Prisma.CaseFileWhereInput = {
    AND: [
      { job: { AND: scopedJobWhere(s) } },
      range ? { createdAt: range } : {},
      s.tokens.length
        ? {
            OR: [
              { AND: s.tokens.map((t) => ({ OR: own(t) })) },
              // One folder must account for every word the case file itself doesn't.
              { folders: { some: { AND: s.tokens.map((t) => ({ OR: [...folder(t), { caseFile: { OR: own(t) } }] })) } } },
            ],
          }
        : {},
    ],
  };
  return {
    count: () => prisma.caseFile.count({ where }),
    async find(page) {
      const rows = await prisma.caseFile.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...page,
        select: { id: true, displayId: true, createdAt: true, job: { select: { displayId: true, title: true, status: true, client: jobClientSelect, endClient: true } } },
      });
      return rows.map((c) => ({
        id: c.id,
        href: `/admin/case-files/${c.job.displayId}`,
        title: c.job.title,
        details: present([c.displayId, c.job.displayId, visibleClient(s.ctx, c.job.client)?.name, endClientDetail(s, c.job)]),
        badge: jobBadge(c.job.status),
        date: c.createdAt.toISOString(),
      }));
    },
  };
}

async function documentsSection(s: Search): Promise<Section> {
  const range = dateRange(s);
  const where: Prisma.DocumentWhereInput = {
    AND: [
      // Documents submitted with an application; profile-only documents are candidate-private.
      { status: "ACTIVE", applicationId: { not: null }, application: { AND: await scopedApplicationWhere(s) } },
      s.filters.docType ? { type: s.filters.docType as Prisma.DocumentWhereInput["type"] } : {},
      // The application page shows no upload dates, so documents go by when the candidate applied.
      range ? { application: { appliedAt: range } } : {},
      await keywordWhere<Prisma.DocumentWhereInput>(s, (t) => [
        { fileName: t.like },
        { application: { displayId: t.like } },
        { application: { candidate: { OR: [{ firstName: t.like }, { lastName: t.like }] } } },
      ]),
    ],
  };
  return {
    count: () => prisma.document.count({ where }),
    async find(page) {
      const rows = await prisma.document.findMany({
        where,
        orderBy: [{ application: { appliedAt: "desc" } }, { id: "desc" }],
        ...page,
        select: {
          id: true, fileName: true, type: true, sizeBytes: true,
          application: { select: { displayId: true, appliedAt: true, candidate: { select: { firstName: true, lastName: true } } } },
        },
      });
      return rows.map((d) => ({
        id: d.id,
        href: `/admin/applications/${d.application!.displayId}`,
        title: d.fileName,
        details: [DOCUMENT_TYPE_LABELS[d.type], fullName(d.application!.candidate), d.application!.displayId, formatFileSize(d.sizeBytes)],
        date: d.application!.appliedAt.toISOString(),
      }));
    },
  };
}

async function sourcesSection(s: Search): Promise<Section> {
  const where: Prisma.ClientWhereInput = {
    AND: [
      s.filters.sourceStatus ? { isActive: s.filters.sourceStatus === "active" } : {},
      await keywordWhere<Prisma.ClientWhereInput>(
        s,
        (t) => [
          { name: t.like }, { contactName: t.like }, { contactEmail: t.like }, { website: t.like }, { notes: t.like },
          ...(t.phone ? [{ contactPhone: { contains: t.phone } }] : []),
        ],
        { phone: (digits) => ({ contactPhone: { contains: digits } }) },
      ),
    ],
  };
  return {
    count: () => prisma.client.count({ where }),
    async find(page) {
      const rows = await prisma.client.findMany({
        where,
        orderBy: [{ isActive: "desc" }, { name: "asc" }, { id: "asc" }],
        ...page,
        select: { id: true, name: true, contactName: true, contactEmail: true, contactPhone: true, isActive: true },
      });
      return rows.map((c) => ({
        id: c.id,
        href: `/admin/sources/${c.id}`,
        title: c.name,
        details: present([c.contactName, c.contactEmail, c.contactPhone && formatPhone(c.contactPhone)]),
        badge: c.isActive ? { label: "Active", tone: "success" } : { label: "Inactive", tone: "muted" },
      }));
    },
  };
}

async function usersSection(s: Search): Promise<Section> {
  const range = dateRange(s);
  const where: Prisma.UserWhereInput = {
    AND: [
      { type: "STAFF" },
      s.filters.userStatus ? { isActive: s.filters.userStatus === "active" } : {},
      s.filters.role ? { roles: { some: { roleId: s.filters.role } } } : {},
      range ? { createdAt: range } : {},
      await keywordWhere<Prisma.UserWhereInput>(s, (t) => [
        { firstName: t.like }, { lastName: t.like }, { email: t.like }, { roles: { some: { role: { name: t.like } } } },
      ]),
    ],
  };
  return {
    count: () => prisma.user.count({ where }),
    async find(page) {
      const rows = await prisma.user.findMany({
        where,
        orderBy: [{ isActive: "desc" }, { firstName: "asc" }, { id: "asc" }],
        ...page,
        select: { id: true, firstName: true, lastName: true, email: true, isActive: true, createdAt: true, roles: { select: { role: { select: { name: true } } } } },
      });
      return rows.map((u) => ({
        id: u.id,
        href: `/admin/users/${u.id}`,
        title: fullName(u),
        details: present([u.email, u.roles.map((r) => r.role.name).join(", ")]),
        badge: u.isActive ? { label: "Active", tone: "success" } : { label: "Deactivated", tone: "muted" },
        date: u.createdAt.toISOString(),
      }));
    },
  };
}

async function rolesSection(s: Search): Promise<Section> {
  const where: Prisma.RoleWhereInput = {
    AND: [
      s.filters.roleType ? { isSystem: s.filters.roleType === "system" } : {},
      await keywordWhere<Prisma.RoleWhereInput>(s, (t) => [{ name: t.like }, { description: t.like }]),
    ],
  };
  return {
    count: () => prisma.role.count({ where }),
    async find(page) {
      const rows = await prisma.role.findMany({
        where,
        orderBy: [{ isSystem: "desc" }, { name: "asc" }],
        ...page,
        select: { id: true, name: true, description: true, isSystem: true },
      });
      return rows.map((r) => ({
        id: r.id,
        href: `/admin/roles/${r.id}`,
        title: r.name,
        details: present([r.description]),
        badge: { label: r.isSystem ? "Built-in" : "Custom", tone: "muted" },
      }));
    },
  };
}

const SECTIONS: Record<SearchModule, (s: Search) => Promise<Section>> = {
  jobs: jobsSection,
  candidates: candidatesSection,
  applications: applicationsSection,
  "case-files": caseFilesSection,
  documents: documentsSection,
  sources: sourcesSection,
  users: usersSection,
  roles: rolesSection,
};

/** Sections to run for this user and these filters; refuses users without global search. */
function sectionsFor(ctx: StaffContext, filters: SearchFilters): SearchModule[] {
  if (!ctx.can(P.SEARCH_GLOBAL)) throw new ForbiddenError("You do not have access to global search.");
  return modulesForFilters(filters, permittedModules(ctx.can));
}

// ----- Entry points -----

/**
 * The results page: counts for every section, and either the first `preview` results of each or
 * one page of `request.type`.
 */
export async function searchAll(
  ctx: StaffContext,
  request: SearchRequest,
  options: { timeZone: string; page: number; pageSize: number; preview: number },
): Promise<{ total: number; groups: SearchGroup[] }> {
  const modules = sectionsFor(ctx, request.filters);
  if (!request.q && !hasFilters(request.filters)) return { total: 0, groups: [] };
  const s = createSearch(ctx, request.q, request.filters, options.timeZone);
  const groups = await Promise.all(
    modules.map(async (module): Promise<SearchGroup> => {
      const section = await SECTIONS[module](s);
      const total = await section.count();
      if (!total || (request.type && request.type !== module)) return { module, total, hits: [] };
      const page = request.type ? { skip: (options.page - 1) * options.pageSize, take: options.pageSize } : { skip: 0, take: options.preview };
      return { module, total, hits: await section.find(page) };
    }),
  );
  return { total: groups.reduce((sum, g) => sum + g.total, 0), groups };
}

/** The top-bar search: the first few results of each section for a keyword. */
export async function searchQuick(ctx: StaffContext, q: string, take = 4) {
  const modules = sectionsFor(ctx, {});
  const s = createSearch(ctx, q, {}, "UTC");
  if (!s.tokens.length) return [];
  const groups = await Promise.all(
    modules.map(async (module) => {
      const hits = await (await SECTIONS[module](s)).find({ skip: 0, take: take + 1 });
      return { module, hits: hits.slice(0, take), more: hits.length > take };
    }),
  );
  return groups.filter((g) => g.hits.length);
}

export type SearchFilterOptions = { sources: { id: string; name: string }[]; creators: { id: string; name: string }[]; roles: { id: string; name: string }[] };

/** Choices for filters whose values come from the database, only those the user may see. */
export async function loadFilterOptions(ctx: StaffContext): Promise<SearchFilterOptions> {
  if (!ctx.can(P.SEARCH_GLOBAL)) throw new ForbiddenError("You do not have access to global search.");
  const [sources, creators, roles] = await Promise.all([
    ctx.can(P.CLIENT_VIEW) ? prisma.client.findMany({ select: { id: true, name: true, isActive: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }) : [],
    ctx.can(P.JOB_VIEW_ALL)
      ? prisma.user.findMany({ where: { createdJobs: { some: jobScopeWhere(ctx) } }, select: { id: true, firstName: true, lastName: true }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] })
      : [],
    ctx.can(P.USER_MANAGE) ? prisma.role.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
  ]);
  return {
    sources: sources.map((c) => ({ id: c.id, name: c.isActive ? c.name : `${c.name} (inactive)` })),
    creators: creators.map((u) => ({ id: u.id, name: fullName(u) })),
    roles,
  };
}
