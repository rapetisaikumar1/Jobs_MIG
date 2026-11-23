/** Global search against a real PostgreSQL database: matching, every filter, and access control. */
import { beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ForbiddenError } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { ALL_PERMISSIONS, PERMISSIONS as P, resolvePermissions, SYSTEM_ROLES, type Permission } from "@/modules/access-control/permissions";
import { syncRolesAndPermissions } from "@/modules/access-control/sync";
import { buildCandidateSnapshot } from "@/modules/candidates/snapshot";
import { replaceCandidateSkills, replaceJobSkills } from "@/modules/candidates/skills";
import { SEARCH_MODULES, parseSearchRequest, type SearchModule } from "@/modules/search/filters";
import { loadFilterOptions, searchAll, searchQuick } from "@/modules/search/queries";

const enabled = !!process.env.TEST_DATABASE_URL;
type Found = Partial<Record<SearchModule, string[]>>;

const people: Record<string, { id: string; email: string }> = {};
const ids: Record<string, string> = {};

function ctxFor(who: string, permissions: Permission[]): StaffContext {
  const set = resolvePermissions([permissions]);
  return {
    user: { ...people[who], firstName: who, lastName: "Test" }, permissions: set, roleKeys: [], roleNames: [], isSuperAdmin: false, can: (p) => set.has(p),
  };
}
const superAdmin = () => ctxFor("root", ALL_PERMISSIONS);
const recruiter = () => ctxFor("rita", SYSTEM_ROLES.RECRUITER.permissions);

/** Runs a search the way the page does, from URL parameters. */
async function run(ctx: StaffContext, params: Record<string, string>, page = 1, pageSize = 50) {
  return searchAll(ctx, parseSearchRequest(params, ctx.can), { timeZone: "UTC", page, pageSize, preview: 50 });
}
/** Titles found per section (only sections with results), checking counts agree with the rows. */
async function found(ctx: StaffContext, params: Record<string, string>): Promise<Found> {
  const { total, groups } = await run(ctx, params);
  for (const g of groups) expect(g.hits.length, g.module).toBe(g.total);
  expect(total).toBe(groups.reduce((n, g) => n + g.hits.length, 0));
  return Object.fromEntries(groups.filter((g) => g.total).map((g) => [g.module, g.hits.map((h) => h.title).sort()]));
}

async function makeJob(key: string, createdBy: string, data: Partial<Prisma.JobUncheckedCreateInput>, skills: string[] = []) {
  const job = await prisma.job.create({
    data: {
      title: key, description: "Plain text.", country: "US", states: ["TX"], state: "TX", city: "Austin", workArrangement: "HYBRID", employmentType: "FULL_TIME",
      status: "PUBLISHED", createdById: people[createdBy].id, createdAt: new Date("2026-05-10T12:00:00Z"), ...data, caseFile: { create: { createdAt: data.createdAt ?? new Date("2026-05-10T12:00:00Z") } },
    },
  });
  await replaceJobSkills(prisma, job.id, skills, []);
  ids[key] = job.id;
  return job;
}

async function makeCandidate(key: string, data: Partial<Prisma.CandidateProfileUncheckedCreateInput>, skills: string[] = []) {
  const c = await prisma.candidateProfile.create({
    data: { firstName: key, lastName: "Person", email: `${key.toLowerCase()}@mail.test`, country: "US", state: "TX", city: "Dallas", ...data },
  });
  await replaceCandidateSkills(prisma, c.id, skills, []);
  ids[key] = c.id;
  return c;
}

async function apply(key: string, candidate: string, job: string, data: Partial<Prisma.ApplicationUncheckedCreateInput> = {}) {
  const profile = await prisma.candidateProfile.findUniqueOrThrow({ where: { id: ids[candidate] }, include: { skills: { include: { skill: true } } } });
  const caseFile = await prisma.caseFile.findUniqueOrThrow({ where: { jobId: ids[job] } });
  const app = await prisma.application.create({
    data: {
      candidateId: profile.id, jobId: ids[job], source: "JOB_PORTAL", appliedAt: new Date("2026-06-15T12:00:00Z"),
      candidateSnapshot: buildCandidateSnapshot(profile, null) as unknown as Prisma.InputJsonValue, ...data, folder: { create: { caseFileId: caseFile.id } },
    },
    include: { folder: true },
  });
  await prisma.document.create({
    data: {
      type: "RESUME", status: "ACTIVE", fileName: `${candidate}-resume.pdf`, mimeType: "application/pdf", sizeBytes: 2048, storagePath: `t/${app.id}`,
      candidateId: profile.id, applicationId: app.id, folderId: app.folder!.id, createdAt: new Date("2026-06-15T12:00:00Z"),
    },
  });
  ids[key] = app.id;
  return app;
}

describe.skipIf(!enabled)("global search (PostgreSQL)", () => {
  beforeAll(async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_logs')`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    await syncRolesAndPermissions(prisma);
    const roles = Object.fromEntries((await prisma.role.findMany()).map((r) => [r.key, r.id]));
    for (const [key, role, active] of [["root", "SUPER_ADMIN", true], ["rita", "RECRUITER", true], ["olaf", "RECRUITER", false]] as const) {
      const user = await prisma.user.create({
        data: { id: crypto.randomUUID(), email: `${key}@staff.test`, firstName: key, lastName: "Staffer", type: "STAFF", isActive: active, createdAt: new Date("2026-04-01T12:00:00Z"), roles: { create: { roleId: roles[role] } } },
      });
      people[key] = { id: user.id, email: user.email };
    }
    ids.recruiterRole = roles.RECRUITER;
    ids.customRole = (await prisma.role.create({ data: { name: "Night Auditor", description: "Looks after ledgers" } })).id;
    await prisma.user.create({ data: { id: crypto.randomUUID(), email: "portal@mail.test", firstName: "Portal", lastName: "Login", type: "CANDIDATE" } });

    const acme = await prisma.client.create({ data: { name: "Acme Corp", contactName: "Wanda Contact", contactEmail: "wanda@acme.test", contactPhone: "+14165550177", website: "https://acme.test", notes: "Prefers mornings" } });
    const globex = await prisma.client.create({ data: { name: "Globex", isActive: false } });
    ids.acme = acme.id;
    ids.globex = globex.id;

    // Rita created one job; everything else belongs to root.
    await makeJob("Rita Java Job", "rita", { clientId: acme.id, minExperience: 3, maxExperience: 6, applicationDeadline: new Date("2026-09-01") }, ["Java", "Kafka"]);
    await makeJob("Root Python Job", "root", {
      clientId: globex.id, country: "CA", state: "ON", states: ["ON", "QC"], city: "Toronto", workArrangement: "ONSITE", employmentType: "CONTRACT", status: "DRAFT",
      description: "Needs zebrafish expertise.", minExperience: 8, createdAt: new Date("2026-07-20T12:00:00Z"), applicationDeadline: new Date("2026-12-01"),
    }, ["Python"]);
    await makeJob("Remote 100%_Go Job", "root", { workArrangement: "REMOTE", employmentType: "PART_TIME", status: "CLOSED", city: "Ghosttown", state: "WA", states: ["WA"] }, ["JavaScript"]);

    await makeCandidate("Alice", { phone: "+14165550101", professionalTitle: "Java Engineer", currentEmployer: "Shopify", totalExperienceYears: 5, highestQualification: "BACHELOR", workAuthStatus: "CITIZEN", noticePeriodDays: 14, preferredWorkArrangements: ["REMOTE"], preferredEmploymentTypes: ["CONTRACT"] }, ["Java"]);
    await makeCandidate("Bob", { phone: "+12065550199", professionalTitle: "Python Engineer", totalExperienceYears: 10, highestQualification: "MASTER", workAuthStatus: "REQUIRES_SPONSORSHIP", noticePeriodDays: 60, country: "CA", state: "ON", city: "Ottawa", preferredWorkArrangements: ["ONSITE"], preferredEmploymentTypes: ["FULL_TIME"] }, ["Python"]);
    await makeCandidate("Carol", { professionalTitle: "Analyst" }, ["Java"]); // no years, qualification, ...
    await makeCandidate("Dora", { phone: "+13125550142", professionalTitle: "Never Applied", totalExperienceYears: 5 }, ["Java"]);

    await apply("alice-rita", "Alice", "Rita Java Job", { status: "INTERVIEW" });
    await apply("alice-root", "Alice", "Root Python Job", { status: "REJECTED", appliedAt: new Date("2026-08-01T12:00:00Z") });
    await apply("bob-root", "Bob", "Root Python Job");
    // Carol applied to root's job, but the application is assigned to Rita.
    await apply("carol-root", "Carol", "Root Python Job", { assignedRecruiterId: people.rita.id, status: "UNDER_REVIEW" });

    // Later profile edits and staff-only or candidate-private data that no admin page shows.
    await prisma.candidateProfile.update({ where: { id: ids.Alice }, data: { currentEmployer: "SecretNewEmployer", professionalTitle: "SecretNewTitle", totalExperienceYears: 25, alternatePhone: "+19995550123", internalNotes: "hush-internal", postalCode: "HUSHPOST" } });
    await replaceCandidateSkills(prisma, ids.Alice, ["COBOL"], []);
    await prisma.job.update({ where: { id: ids["Rita Java Job"] }, data: { internalNotes: "hush-jobnote" } });
    await prisma.document.create({ data: { type: "RESUME", status: "ACTIVE", fileName: "private-profile.pdf", mimeType: "application/pdf", sizeBytes: 1, storagePath: "t/private", candidateId: ids.Alice } });
    await prisma.document.create({ data: { type: "COVER_LETTER", status: "PENDING", fileName: "pending-upload.pdf", mimeType: "application/pdf", sizeBytes: 1, storagePath: "t/pending", candidateId: ids.Alice, applicationId: ids["alice-rita"] } });
    await prisma.document.create({ data: { type: "COVER_LETTER", status: "ACTIVE", fileName: "letter.pdf", mimeType: "application/pdf", sizeBytes: 1, storagePath: "t/letter", candidateId: ids.Alice, applicationId: ids["alice-rita"], createdAt: new Date("2026-06-15T12:00:00Z") } });
    await prisma.applicationNote.create({ data: { applicationId: ids["alice-rita"], body: "hush-appnote" } });
  });

  describe("keywords", () => {
    it("finds records across every section", async () => {
      expect(await found(superAdmin(), { q: "java" })).toEqual({
        jobs: ["Remote 100%_Go Job", "Rita Java Job"], // JavaScript and Java skills
        candidates: ["Alice Person", "Carol Person"],
        applications: ["Alice Person", "Alice Person", "Carol Person"],
        "case-files": ["Rita Java Job"],
      });
      expect(await found(superAdmin(), { q: "acme" })).toEqual({
        jobs: ["Rita Java Job"], applications: ["Alice Person"], "case-files": ["Rita Java Job"], sources: ["Acme Corp"],
      });
      expect(await found(superAdmin(), { q: "rita" })).toMatchObject({ users: ["rita Staffer"], jobs: ["Rita Java Job"] });
      expect(await found(superAdmin(), { q: "ledgers" })).toEqual({ roles: ["Night Auditor"] });
      expect(await found(superAdmin(), { q: "alice-resume" })).toEqual({ documents: ["Alice-resume.pdf", "Alice-resume.pdf"] });
    });
    it("matches IDs in any case", async () => {
      const app = await prisma.application.findUniqueOrThrow({ where: { id: ids["bob-root"] }, include: { folder: true, candidate: true, job: { include: { caseFile: true } } } });
      expect((await found(superAdmin(), { q: app.displayId.toLowerCase() })).applications).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: app.folder!.displayId })).applications).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: app.folder!.displayId }))["case-files"]).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: app.candidate.displayId })).candidates).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: app.job.displayId })).jobs).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: app.job.caseFile!.displayId }))["case-files"]).toEqual(["Root Python Job"]);
    });
    it.each(["+14165550101", "(416) 555-0101", "416-555-0101", "4165550101", "0101"])("matches the phone number %s", async (q) => {
      expect(await found(superAdmin(), { q })).toMatchObject({ candidates: ["Alice Person"], applications: ["Alice Person", "Alice Person"] });
    });
    it("matches source contacts, emails, places and work arrangements", async () => {
      expect(await found(superAdmin(), { q: "416 555 0177" })).toEqual({ sources: ["Acme Corp"] });
      expect((await found(superAdmin(), { q: "wanda@acme.test" })).sources).toEqual(["Acme Corp"]);
      expect((await found(superAdmin(), { q: "bob@mail.test" })).candidates).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: "ontario" })).jobs).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: "ontario" })).candidates).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: "on-site" })).jobs).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: "remote" })).jobs).toEqual(["Remote 100%_Go Job"]);
      // A remote job's leftover city and state are not shown anywhere, so they don't match.
      expect(await found(superAdmin(), { q: "ghosttown" })).toEqual({});
      expect((await found(superAdmin(), { q: "washington" })).jobs).toBeUndefined();
    });
    it("matches a place named by the whole query, and all words within one case folder", async () => {
      await prisma.candidateProfile.update({ where: { id: ids.Bob }, data: { state: "NJ", country: "US" } });
      expect((await found(superAdmin(), { q: "New Jersey" })).candidates).toEqual(["Bob Person"]);
      expect((await found(superAdmin(), { q: "New Jersey" })).applications).toEqual(["Bob Person"]);
      await prisma.candidateProfile.update({ where: { id: ids.Bob }, data: { state: "ON", country: "CA" } });
      expect((await found(superAdmin(), { q: "bob person" }))["case-files"]).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: "bob python" }))["case-files"]).toEqual(["Root Python Job"]);
      expect((await found(superAdmin(), { q: "bob carol" }))["case-files"]).toBeUndefined(); // both applied, in different folders
    });
    it("shows the application that matched the filters", async () => {
      const hit = (await run(superAdmin(), { to: "2026-06-30", q: "alice", type: "candidates" })).groups.find((g) => g.module === "candidates")!.hits[0];
      expect(hit.date).toBe("2026-06-15T12:00:00.000Z");
    });
    it("never shows or filters on when a document was uploaded (the application page doesn't)", async () => {
      await prisma.document.updateMany({ where: { storagePath: "t/letter" }, data: { createdAt: new Date("2024-02-02") } });
      expect((await found(superAdmin(), { to: "2024-12-31" })).documents).toBeUndefined();
      expect(JSON.stringify(await run(superAdmin(), { q: "letter.pdf" }))).not.toContain("2024-02-02");
    });
    it("requires every word, in any field and order", async () => {
      expect((await found(superAdmin(), { q: "toronto python" })).jobs).toEqual(["Root Python Job"]);
      expect(await found(superAdmin(), { q: "toronto kafka" })).toEqual({});
      expect((await found(superAdmin(), { q: "person alice" })).candidates).toEqual(["Alice Person"]);
      expect((await found(superAdmin(), { q: "alice rita" })).applications).toEqual(["Alice Person"]);
    });
    it("treats wildcards and odd input literally", async () => {
      expect(await found(superAdmin(), { q: "100%_go" })).toEqual({ jobs: ["Remote 100%_Go Job"], "case-files": ["Remote 100%_Go Job"] });
      for (const q of ["%", "_"]) expect(await found(superAdmin(), { q }), q).toEqual({ jobs: ["Remote 100%_Go Job"], "case-files": ["Remote 100%_Go Job"] });
      for (const q of ["\\", "'; DROP TABLE jobs;--", "a\\%b", "{}", '"', "🚀", "Ω".repeat(90), Array(40).fill("x1").join(" ")]) expect(await found(superAdmin(), { q }), q).toEqual({});
    });
    it("ranks title matches before description matches, and pages through results", async () => {
      await makeJob("Zebrafish Specialist", "root", { createdAt: new Date("2020-01-01") });
      const hits = async (page: number) => (await run(superAdmin(), { q: "zebrafish", type: "jobs" }, page, 1)).groups.find((g) => g.module === "jobs")!;
      expect((await hits(1)).hits.map((h) => h.title)).toEqual(["Zebrafish Specialist"]);
      expect((await hits(2)).hits.map((h) => h.title)).toEqual(["Root Python Job"]);
      expect((await hits(3)).hits).toEqual([]);
      expect((await hits(1)).total).toBe(2);
      await prisma.caseFile.delete({ where: { jobId: ids["Zebrafish Specialist"] } });
      await prisma.job.delete({ where: { id: ids["Zebrafish Specialist"] } });
    });
    it("returns nothing without a keyword or filter", async () => {
      expect(await run(superAdmin(), {})).toEqual({ total: 0, groups: [] });
      expect(await searchQuick(superAdmin(), "   ")).toEqual([]);
    });
    it("quick search caps each section and says when there is more", async () => {
      const groups = await searchQuick(superAdmin(), "person", 2);
      const apps = groups.find((g) => g.module === "applications")!;
      expect(apps.hits).toHaveLength(2);
      expect(apps.more).toBe(true);
      expect(groups.every((g) => g.hits.length > 0)).toBe(true);
    });
    it("links to records that exist", async () => {
      const groups = (await run(superAdmin(), { q: "alice" })).groups;
      const candidate = groups.find((g) => g.module === "candidates")!.hits[0];
      expect(candidate.href).toBe("/admin/applications?q=alice%40mail.test"); // two applications: her applications list
      expect(candidate.details).toContain("2 applications");
      const bob = (await run(superAdmin(), { q: "bob" })).groups.find((g) => g.module === "candidates")!.hits[0];
      expect(bob.href).toMatch(/^\/admin\/applications\/MIG-APP-\d+$/);
    });
  });

  describe("filters", () => {
    const cases: [string, Record<string, string>, Found][] = [
      ["date from", { from: "2026-07-21" }, { candidates: ["Alice Person"], applications: ["Alice Person"], documents: ["Alice-resume.pdf"] }],
      ["date to", { to: "2026-04-01" }, { users: ["olaf Staffer", "rita Staffer", "root Staffer"] }],
      ["date range", { from: "2026-07-20", to: "2026-07-20" }, { jobs: ["Root Python Job"], "case-files": ["Root Python Job"] }],
      ["country", { country: "CA" }, { jobs: ["Root Python Job"], "case-files": ["Root Python Job"], candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["state (any of a job's states)", { state: "QC" }, { jobs: ["Root Python Job"], "case-files": ["Root Python Job"] }],
      ["state of remote jobs is ignored", { state: "WA" }, {}],
      ["city", { city: "ottawa" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["skill, exactly", { skills: "java" }, {
        jobs: ["Rita Java Job"], "case-files": ["Rita Java Job"], candidates: ["Alice Person", "Carol Person"],
        applications: ["Alice Person", "Alice Person", "Carol Person"], documents: ["Alice-resume.pdf", "Alice-resume.pdf", "Carol-resume.pdf", "letter.pdf"],
      }],
      ["all skills", { skills: "Java,Kafka" }, { jobs: ["Rita Java Job"], "case-files": ["Rita Java Job"] }],
      ["unknown skill", { skills: "Nope" }, {}],
      ["job status", { jobStatus: "DRAFT" }, {
        jobs: ["Root Python Job"], "case-files": ["Root Python Job"], candidates: ["Alice Person", "Bob Person", "Carol Person"],
        applications: ["Alice Person", "Bob Person", "Carol Person"], documents: ["Alice-resume.pdf", "Bob-resume.pdf", "Carol-resume.pdf"],
      }],
      ["no source", { source: "none" }, { jobs: ["Remote 100%_Go Job"], "case-files": ["Remote 100%_Go Job"] }],
      ["work arrangement", { arrangement: "REMOTE" }, { jobs: ["Remote 100%_Go Job"], "case-files": ["Remote 100%_Go Job"] }],
      ["employment type", { employment: "PART_TIME" }, { jobs: ["Remote 100%_Go Job"], "case-files": ["Remote 100%_Go Job"] }],
      ["years required within range", { experience: "4", arrangement: "HYBRID" }, { jobs: ["Rita Java Job"], "case-files": ["Rita Java Job"], candidates: ["Alice Person"], applications: ["Alice Person"], documents: ["Alice-resume.pdf", "letter.pdf"] }],
      ["years required, open-ended", { experience: "20" }, {
        jobs: ["Root Python Job"], "case-files": ["Root Python Job"], candidates: ["Alice Person", "Bob Person", "Carol Person"],
        applications: ["Alice Person", "Bob Person", "Carol Person"], documents: ["Alice-resume.pdf", "Bob-resume.pdf", "Carol-resume.pdf"],
      }],
      ["deadline range", { deadlineFrom: "2026-09-01", deadlineTo: "2026-09-01", skills: "Kafka" }, { jobs: ["Rita Java Job"], "case-files": ["Rita Java Job"] }],
      ["application status", { appStatus: "INTERVIEW" }, { candidates: ["Alice Person"], applications: ["Alice Person"], documents: ["Alice-resume.pdf", "letter.pdf"] }],
      ["experience range", { expMin: "6", expMax: "12" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["experience upper bound skips unknown", { expMax: "60" }, { candidates: ["Alice Person", "Bob Person"], applications: ["Alice Person", "Alice Person", "Bob Person"], documents: ["Alice-resume.pdf", "Alice-resume.pdf", "Bob-resume.pdf", "letter.pdf"] }],
      ["qualification", { qualification: "MASTER" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["work authorization", { workAuth: "REQUIRES_SPONSORSHIP" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["notice period", { notice: "30", appStatus: "INTERVIEW" }, { candidates: ["Alice Person"], applications: ["Alice Person"], documents: ["Alice-resume.pdf", "letter.pdf"] }],
      ["preferred arrangement", { prefArrangement: "ONSITE" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["preferred employment", { prefEmployment: "FULL_TIME" }, { candidates: ["Bob Person"], applications: ["Bob Person"], documents: ["Bob-resume.pdf"] }],
      ["document type", { docType: "COVER_LETTER" }, { documents: ["letter.pdf"] }],
      ["source status", { sourceStatus: "inactive" }, { sources: ["Globex"] }],
      ["user status", { userStatus: "inactive" }, { users: ["olaf Staffer"] }],
      ["role type", { roleType: "custom" }, { roles: ["Night Auditor"] }],
      ["keyword with filters", { q: "engineer", appStatus: "REJECTED", qualification: "BACHELOR" }, { candidates: ["Alice Person"], applications: ["Alice Person"] }],
      ["filters from different sections that no section shares", { docType: "RESUME", roleType: "custom" }, {}],
    ];
    it.each(cases)("%s", async (_name, params, expected) => {
      expect(await found(superAdmin(), params)).toEqual(expected);
    });
    it("source, job ID, creator and user role", async () => {
      const job = await prisma.job.findUniqueOrThrow({ where: { id: ids["Rita Java Job"] } });
      const expected = { jobs: ["Rita Java Job"], "case-files": ["Rita Java Job"], candidates: ["Alice Person"], applications: ["Alice Person"], documents: ["Alice-resume.pdf", "letter.pdf"] };
      expect(await found(superAdmin(), { source: ids.acme })).toEqual(expected);
      expect(await found(superAdmin(), { job: job.displayId.toLowerCase() })).toEqual(expected);
      expect(await found(superAdmin(), { createdBy: people.rita.id })).toEqual(expected);
      expect(await found(superAdmin(), { role: ids.recruiterRole })).toEqual({ users: ["olaf Staffer", "rita Staffer"] });
      expect(await found(superAdmin(), { role: ids.recruiterRole, userStatus: "active" })).toEqual({ users: ["rita Staffer"] });
    });
    it("a candidate matches only when one and the same application has everything asked for", async () => {
      // Alice: INTERVIEW on Rita's published job, REJECTED on root's draft job.
      expect(await found(superAdmin(), { appStatus: "INTERVIEW", jobStatus: "DRAFT" })).toEqual({});
      expect(await found(superAdmin(), { appStatus: "REJECTED", to: "2026-06-01" })).toEqual({});
    });
    it("uses the viewer's time zone for days", async () => {
      const at = async (timeZone: string) =>
        (await searchAll(superAdmin(), { q: "", filters: { from: "2026-07-21" }, type: "jobs" }, { timeZone, page: 1, pageSize: 10, preview: 5 })).groups.find((g) => g.module === "jobs")!.total;
      expect(await at("UTC")).toBe(0);
      expect(await at("Pacific/Auckland")).toBe(1); // 12:00 UTC is the next day there
    });
  });

  describe("access control", () => {
    it("is refused without the global search permission, whatever else the user holds", async () => {
      const ctx = ctxFor("root", ALL_PERMISSIONS.filter((p) => p !== P.SEARCH_GLOBAL));
      await expect(searchAll(ctx, { q: "java", filters: {} }, { timeZone: "UTC", page: 1, pageSize: 5, preview: 5 })).rejects.toThrow(ForbiddenError);
      await expect(searchQuick(ctx, "java")).rejects.toThrow(ForbiddenError);
      await expect(loadFilterOptions(ctx)).rejects.toThrow(ForbiddenError);
    });
    it("a recruiter finds only their jobs, those jobs' applications, and applications assigned to them", async () => {
      expect(await found(recruiter(), { q: "person" })).toEqual({ candidates: ["Alice Person", "Carol Person"], applications: ["Alice Person", "Carol Person"], documents: ["Alice-resume.pdf", "Carol-resume.pdf", "letter.pdf"], "case-files": ["Rita Java Job"] });
      expect(await found(recruiter(), { q: "bob" })).toEqual({});
      expect(await found(recruiter(), { q: "4165550101" })).toEqual({ candidates: ["Alice Person"], applications: ["Alice Person"] });
      expect((await found(recruiter(), { q: "python" })).jobs).toBeUndefined();
      const alice = (await run(recruiter(), { q: "alice" })).groups.find((g) => g.module === "candidates")!.hits[0];
      expect(alice.href).toMatch(/^\/admin\/applications\/MIG-APP/); // her other application is out of scope and not counted
      expect(alice.details.join()).not.toContain("applications");
    });
    it("quick search is scoped the same way", async () => {
      const titles = async (ctx: StaffContext, q: string) => (await searchQuick(ctx, q, 50)).flatMap((g) => g.hits.map((h) => `${g.module}:${h.title}`)).sort();
      expect(await titles(recruiter(), "bob")).toEqual([]);
      expect(await titles(recruiter(), "zebrafish")).toEqual([]);
      expect(await titles(recruiter(), "root staffer")).toEqual([]);
      expect(await titles(recruiter(), "alice person")).toEqual(["applications:Alice Person", "candidates:Alice Person", "case-files:Rita Java Job", "documents:Alice-resume.pdf", "documents:letter.pdf"].sort());
    });
    it.each(Object.keys({ jobs: 1, candidates: 1, applications: 1, "case-files": 1, documents: 1, sources: 1, users: 1, roles: 1 }) as SearchModule[])(
      "%s never run without their permission",
      async (module) => {
        const needed: Record<SearchModule, Permission[]> = {
          jobs: [P.SEARCH_GLOBAL], candidates: [P.APPLICATION_VIEW], applications: [P.APPLICATION_VIEW], "case-files": [P.CASE_FILE_VIEW],
          documents: [P.DOCUMENT_VIEW, P.APPLICATION_VIEW], sources: [P.CLIENT_VIEW], users: [P.USER_MANAGE], roles: [P.ROLE_MANAGE],
        };
        for (const missing of needed[module]) {
          const ctx = ctxFor("root", ALL_PERMISSIONS.filter((p) => p !== missing));
          if (missing === P.SEARCH_GLOBAL) continue;
          for (const params of [{ q: "a" }, { q: "a", type: module }] as Record<string, string>[]) {
            const { groups } = await run(ctx, params);
            expect(groups.map((g) => g.module)).not.toContain(module);
          }
        }
        const { groups } = await run(superAdmin(), { q: "a", type: module });
        expect(groups.map((g) => g.module)).toContain(module);
      },
    );
    it("totals and section counts leave out what the user can't see", async () => {
      const onlyJobs = ctxFor("rita", [P.SEARCH_GLOBAL]);
      expect(await run(onlyJobs, { q: "job" })).toMatchObject({ total: 1, groups: [{ module: "jobs", total: 1 }] });
      expect((await run(onlyJobs, { q: "alice" })).total).toBe(0);
      expect((await run(onlyJobs, { q: "acme" })).total).toBe(0);
    });
    it("a source's name neither matches nor shows without client.view", async () => {
      const noSources = ctxFor("root", ALL_PERMISSIONS.filter((p) => p !== P.CLIENT_VIEW));
      expect(await found(noSources, { q: "acme" })).toEqual({});
      expect(JSON.stringify(await run(noSources, { q: "rita java" }))).not.toContain("Acme");
      expect(JSON.stringify(await run(superAdmin(), { q: "rita java" }))).toContain("Acme");
      // The filter is dropped, so it can't be used to test which jobs a source has.
      expect(await found(noSources, { q: "kafka", source: ids.globex })).toEqual(await found(noSources, { q: "kafka" }));
      expect((await loadFilterOptions(noSources)).sources).toEqual([]);
      // Even a filter that skipped parsing is ignored by the query.
      const raw = await searchAll(noSources, { q: "kafka", filters: { source: ids.globex } }, { timeZone: "UTC", page: 1, pageSize: 5, preview: 5 });
      expect(raw.groups.find((g) => g.module === "jobs")?.total).toBe(1);
    });
    it("an application assigned on someone else's job doesn't expose that job's attributes", async () => {
      // Carol's application shows Rita the job's ID, title and source only.
      expect((await found(recruiter(), { q: "root python" })).applications).toEqual(["Carol Person"]);
      expect((await found(recruiter(), { source: ids.globex })).applications).toEqual(["Carol Person"]);
      for (const params of [{ jobStatus: "DRAFT" }, { arrangement: "ONSITE" }, { employment: "CONTRACT" }, { experience: "20" }, { deadlineTo: "2026-12-31", deadlineFrom: "2026-11-01" }] as Record<string, string>[]) {
        expect(await found(recruiter(), params), JSON.stringify(params)).toEqual({});
      }
      expect(await found(recruiter(), { q: "zebrafish" })).toEqual({});
    });
    it("never matches or returns data no admin page shows", async () => {
      for (const q of ["SecretNewEmployer", "SecretNewTitle", "cobol", "9995550123", "hush", "hushpost", "private-profile", "pending-upload", "dora", "portal@mail.test", "Never Applied"]) {
        expect(await found(superAdmin(), { q }), q).toEqual({});
      }
      expect(await found(superAdmin(), { skills: "COBOL" })).toEqual({});
      expect(await found(superAdmin(), { expMin: "20" })).toEqual({});
      const all = JSON.stringify(await run(superAdmin(), { q: "a" }));
      for (const secret of ["Secret", "hush", "COBOL", "5550123"]) expect(all).not.toContain(secret);
    });
    it("a candidate's other, out-of-scope applications can't be used to match them", async () => {
      const app = await prisma.application.findUniqueOrThrow({ where: { id: ids["alice-root"] } });
      await prisma.application.update({ where: { id: app.id }, data: { candidateSnapshot: { ...(app.candidateSnapshot as object), currentEmployer: "OnlyOnRootJob", totalExperienceYears: 33 } } });
      expect((await found(superAdmin(), { q: "onlyonrootjob" })).candidates).toEqual(["Alice Person"]);
      expect(await found(recruiter(), { q: "onlyonrootjob" })).toEqual({});
      expect(await found(recruiter(), { expMin: "30" })).toEqual({});
      expect(await found(recruiter(), { appStatus: "REJECTED" })).toEqual({});
      expect(await found(recruiter(), { from: "2026-07-25" })).toEqual({});
    });
    it("case-file-only staff get case files, not candidates, applications or documents", async () => {
      const ctx = ctxFor("rita", [P.SEARCH_GLOBAL, P.CASE_FILE_VIEW]);
      expect(await found(ctx, { q: "alice" })).toEqual({ "case-files": ["Rita Java Job"] });
      expect(await found(ctx, { q: "alice@mail.test" })).toEqual({});
      expect(await found(ctx, { q: "bob" })).toEqual({});
    });
    it("filter choices are limited to what the user may see", async () => {
      expect((await loadFilterOptions(superAdmin())).creators.map((c) => c.name)).toEqual(["rita Staffer", "root Staffer"]);
      expect(await loadFilterOptions(recruiter())).toMatchObject({ creators: [], roles: [] });
      expect(await loadFilterOptions(ctxFor("rita", [P.SEARCH_GLOBAL]))).toEqual({ sources: [], creators: [], roles: [] });
    });
    it("scope changes apply to the next search", async () => {
      expect(await found(recruiter(), { q: "bob" })).toEqual({});
      await prisma.application.update({ where: { id: ids["bob-root"] }, data: { assignedRecruiterId: people.rita.id } });
      expect((await found(recruiter(), { q: "bob" })).applications).toEqual(["Bob Person"]);
      await prisma.application.update({ where: { id: ids["bob-root"] }, data: { assignedRecruiterId: null } });
      expect(await found(recruiter(), { q: "bob" })).toEqual({});
    });
    it("every section is covered by these tests", () => expect(SEARCH_MODULES).toHaveLength(8));
  });
});
