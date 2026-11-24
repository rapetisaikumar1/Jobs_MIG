/** Exports against a real PostgreSQL database: the right records, the right values, and nothing the user can't see. */
import { beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AppError, ForbiddenError } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { ALL_PERMISSIONS, PERMISSIONS as P, resolvePermissions, SYSTEM_ROLES, type Permission } from "@/modules/access-control/permissions";
import { syncRolesAndPermissions } from "@/modules/access-control/sync";
import { listApplications, parseApplicationFilters } from "@/modules/applications/queries";
import { listCaseFiles, parseCaseFileFilters } from "@/modules/case-files/queries";
import { buildCandidateSnapshot } from "@/modules/candidates/snapshot";
import { replaceCandidateSkills, replaceJobSkills } from "@/modules/candidates/skills";
import { listAdminJobs, parseAdminJobFilters } from "@/modules/jobs/queries";
import type { ExportModule, ExportScope } from "@/modules/export/catalog";
import { buildExport } from "@/modules/export/service";
import { readCsv, readXlsx } from "../support/xlsx-reader";

const enabled = !!process.env.TEST_DATABASE_URL;
const users: Record<string, { id: string; email: string }> = {};
const ids: Record<string, string> = {};

const ctxFor = (who: string, permissions: Permission[]): StaffContext => {
  const set = resolvePermissions([permissions]);
  return { user: { ...users[who], firstName: who, lastName: "Staff" }, permissions: set, roleKeys: [], roleNames: [], isSuperAdmin: false, can: (p) => set.has(p) };
};
const root = () => ctxFor("root", ALL_PERMISSIONS);
const EXPORTS = [P.JOB_EXPORT, P.CASE_FILE_EXPORT, P.APPLICATION_EXPORT];
const rita = (...without: Permission[]) => ctxFor("rita", [...SYSTEM_ROLES.RECRUITER.permissions, ...EXPORTS].filter((p) => !without.includes(p)));

const build = (ctx: StaffContext, module: ExportModule, params: Record<string, string> = {}, scope: ExportScope = Object.keys(params).length ? "filtered" : "all", format: "csv" | "xlsx" = "csv") =>
  buildExport(ctx, { module, format, scope, params }, "UTC");
const rows = async (...args: Parameters<typeof build>) => readCsv((await build(...args)).chunks);

describe.skipIf(!enabled)("exports (PostgreSQL)", () => {
  beforeAll(async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_logs')`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    await syncRolesAndPermissions(prisma);
    for (const name of ["root", "rita"]) {
      const u = await prisma.user.create({ data: { id: crypto.randomUUID(), email: `${name}@staff.test`, firstName: name, lastName: "Staff", type: "STAFF" } });
      users[name] = { id: u.id, email: u.email };
    }
    const acme = await prisma.client.create({ data: { name: 'Acme "& Sons", Ltd' } });
    ids.acme = acme.id;
    const job = async (key: string, by: string, data: Partial<Prisma.JobUncheckedCreateInput>) => {
      const j = await prisma.job.create({
        data: { title: key, description: "SECRET description", country: "US", states: ["TX"], state: "TX", city: "Austin", workArrangement: "HYBRID", employmentType: "FULL_TIME", status: "PUBLISHED", createdById: users[by].id, internalNotes: "SECRET notes", ...data, caseFile: { create: {} } },
        include: { caseFile: true },
      });
      ids[key] = j.id;
      return j;
    };
    await job("Rita Job", "rita", {
      clientId: acme.id, minExperience: 3, maxExperience: 6, compensationMin: 90000.5, compensationMax: 120000, currency: "CAD", salaryPublic: true, education: "B.Sc.",
      publishedAt: new Date("2026-05-01T12:00:00Z"), createdAt: new Date("2026-04-30T12:00:00Z"), applicationDeadline: new Date("2026-12-31"),
    });
    await replaceJobSkills(prisma, ids["Rita Job"], ["SQL", "Java"], ["AWS"]);
    await job('=Root, "Remote" Job', "root", { workArrangement: "REMOTE", status: "DRAFT", city: null, state: null, states: [], employmentType: "CONTRACT", createdAt: new Date("2026-06-01T12:00:00Z") });
    for (const [key, data] of [
      ["Alice", { phone: "+14165550101", professionalTitle: "Engineer", totalExperienceYears: 5.5, city: "Dallas", state: "TX" }],
      ["Bob", { phone: "+442079460958" }],
      ["Dora", {}],
    ] as const) {
      const c = await prisma.candidateProfile.create({ data: { firstName: key, lastName: "Ñandú", email: `${key.toLowerCase()}@mail.test`, country: "US", alternatePhone: "+19995550000", internalNotes: "SECRET candidate", ...data } });
      await replaceCandidateSkills(prisma, c.id, ["Java"], []);
      ids[key] = c.id;
    }
    const apply = async (key: string, candidate: string, jobKey: string, data: Partial<Prisma.ApplicationUncheckedCreateInput> = {}) => {
      const profile = await prisma.candidateProfile.findUniqueOrThrow({ where: { id: ids[candidate] }, include: { skills: { include: { skill: true } } } });
      const cf = await prisma.caseFile.findUniqueOrThrow({ where: { jobId: ids[jobKey] } });
      const a = await prisma.application.create({
        data: { candidateId: profile.id, jobId: ids[jobKey], source: "JOB_PORTAL", appliedAt: new Date("2026-06-15T12:00:00Z"), candidateSnapshot: buildCandidateSnapshot(profile, null) as unknown as Prisma.InputJsonValue, ...data, folder: { create: { caseFileId: cf.id } } },
      });
      ids[key] = a.id;
    };
    await apply("alice-rita", "Alice", "Rita Job", { status: "SUBMITTED_TO_CLIENT", assignedRecruiterId: users.rita.id, relevantExperienceYears: 4 });
    await apply("alice-root", "Alice", '=Root, "Remote" Job', { appliedAt: new Date("2026-07-01T12:00:00Z") });
    await apply("bob-rita", "Bob", "Rita Job", { appliedAt: new Date("2026-05-20T12:00:00Z") });
    await apply("dora-root", "Dora", '=Root, "Remote" Job', { assignedRecruiterId: users.rita.id, appliedAt: new Date("2026-08-01T12:00:00Z") });
    await prisma.candidateProfile.update({ where: { id: ids.Alice }, data: { professionalTitle: "SECRET later title", totalExperienceYears: 40 } });
  });

  it("jobs: every value matches the record, in Excel and CSV", async () => {
    const j = await prisma.job.findUniqueOrThrow({ where: { id: ids["Rita Job"] }, include: { caseFile: true } });
    const expected = {
      "Job ID": j.displayId, "Job Title": "Rita Job", Source: 'Acme "& Sons", Ltd', "End Client": "", Location: "Austin, Texas, United States", "States / Provinces": "Texas", "Job Status": "Open", "Employment Type": "Full-time", "Work Mode": "Hybrid",
      Experience: "3–6 years", "Salary Minimum": "90000.5", "Salary Maximum": "120000", "Salary Currency": "CAD", "Salary Type": "Annual salary", "Salary Shown Publicly": "Yes", "Required Skills": "Java, SQL", "Preferred Skills": "AWS",
      Education: "B.Sc.", Applications: "2", "Case File ID": j.caseFile!.displayId, "Application Deadline": "2026-12-31", "Posted Date": "2026-05-01", "Closed Date": "", "Created Date": "2026-04-30", "Created By": "rita Staff",
    };
    const csv = await rows(root(), "jobs");
    expect(csv).toHaveLength(2);
    expect(csv[1]).toEqual(expected); // newest first
    expect(csv[0]).toMatchObject({ "Job Title": `'=Root, "Remote" Job`, Location: "United States", "Work Mode": "Remote", "Job Status": "Draft", Experience: "Not specified", "Salary Minimum": "", "Salary Currency": "", "Posted Date": "" });
    const excel = readXlsx((await build(root(), "jobs", {}, "all", "xlsx")).chunks);
    expect(excel[1]).toMatchObject({ "Job ID": j.displayId, "Salary Minimum": 90000.5, Applications: 2, Source: 'Acme "& Sons", Ltd' });
    expect(excel[0]["Job Title"]).toBe('=Root, "Remote" Job');
  });
  it("case files: folders and last activity match the list", async () => {
    const list = await listCaseFiles(root(), {}, 1);
    const csv = await rows(root(), "case-files");
    expect(csv.map((r) => [r["Case File ID"], r["Job ID"], r["Case File Name"].replace(/^'/, ""), Number(r["Application Folders"])])).toEqual(list.caseFiles.map((c) => [c.displayId, c.job.displayId, c.job.title, c._count.folders]));
    expect(csv.map((r) => r["Last Activity"])).toEqual(list.caseFiles.map((c) => c.lastActivityAt.toISOString().slice(0, 16).replace("T", " ")));
    expect(Object.keys(csv[0])).toEqual(["Case File ID", "Case File Name", "Job ID", "Job Title", "Source", "End Client", "Job Status", "Application Folders", "Created Date", "Last Activity", "Created By"]);
  });
  it("applications: candidate, job, case file and folder belong together", async () => {
    const csv = await rows(root(), "applications");
    expect(csv).toHaveLength(4);
    for (const r of csv) {
      const a = await prisma.application.findUniqueOrThrow({ where: { displayId: r["Application ID"] }, include: { candidate: true, job: { include: { caseFile: true, client: true } }, folder: true } });
      expect([r["Candidate ID"], r["Candidate Email"], r["Job ID"], r["Case File ID"], r["Application Folder ID"], r.Source]).toEqual([
        a.candidate.displayId, a.candidate.email, a.job.displayId, a.job.caseFile!.displayId, a.folder!.displayId, a.job.client?.name ?? "",
      ]);
    }
    const alice = csv.find((r) => r["Application Status"] === "Submitted to Source")!;
    expect(alice).toMatchObject({ "Candidate Name": "Alice Ñandú", "Candidate Phone": "(416) 555-0101", "Candidate Location": "Dallas, Texas, United States", "Professional Title": "Engineer", "Total Experience (Years)": "5.5", "Relevant Experience (Years)": "4", "Applied Date": "2026-06-15" });
  });
  it("leaves out everything the pages don't show", async () => {
    for (const m of ["jobs", "case-files", "applications"] as const) {
      const text = Buffer.concat((await build(root(), m)).chunks).toString();
      expect(text).not.toMatch(/SECRET|9995550000|Recruiter/);
    }
  });

  it.each<[ExportModule, Record<string, string>, number]>([
    ["jobs", { q: "rita" }, 1], ["jobs", { status: "DRAFT" }, 1], ["jobs", { client: "ACME" }, 1], ["jobs", { client: "none", status: "DRAFT" }, 1],
    ["case-files", { q: "rita" }, 1], ["case-files", { client: "ACME" }, 1],
    ["applications", { q: "bob" }, 1], ["applications", { status: "APPLIED" }, 3], ["applications", { client: "ACME" }, 2], ["applications", { q: "alice", status: "APPLIED" }, 1],
  ])("%s filtered by %j exports exactly what the list shows", async (module, raw, expected) => {
    const params = raw.client === "ACME" ? { ...raw, client: ids.acme } : raw;
    const ctx = root();
    const listed =
      module === "jobs" ? (await listAdminJobs(ctx, parseAdminJobFilters(ctx, params), 1)).jobs.map((j) => j.displayId)
      : module === "case-files" ? (await listCaseFiles(ctx, parseCaseFileFilters(ctx, params), 1)).caseFiles.map((c) => c.displayId)
      : (await listApplications(ctx, parseApplicationFilters(ctx, params), 1)).rows.map((a) => a.displayId);
    const exported = (await rows(ctx, module, params)).map((r) => Object.values(r)[0]);
    expect(exported).toEqual(listed);
    expect(exported).toHaveLength(expected);
  });
  it("“all” ignores the filters, and the scope is described for the audit logs", async () => {
    expect(await rows(root(), "jobs", { q: "rita" }, "all")).toHaveLength(2);
    expect((await build(root(), "jobs", { q: "rita" }, "all")).scopeText).toBe("all records");
    expect((await build(root(), "jobs", { q: "rita", status: "PUBLISHED" })).scopeText).toBe("filtered results (search, status Open)");
    const { displayId } = await prisma.job.findUniqueOrThrow({ where: { id: ids["Rita Job"] } });
    const byJob = await build(root(), "applications", { job: displayId.toLowerCase(), client: ids.acme });
    expect(byJob).toMatchObject({ count: 2, scopeText: `filtered results (job ${displayId}, one source)` });
    expect((await build(root(), "jobs", { status: "constructor", nonsense: "x" })).scopeText).toBe("all records"); // invalid filters are ignored, as in the list
  });

  it("lists every state of a job open in many", async () => {
    await prisma.job.update({ where: { id: ids["Rita Job"] }, data: { states: ["TX", "WA", "OR", "CA"] } });
    expect((await rows(root(), "jobs", { q: "Rita" }))[0]).toMatchObject({ Location: "Austin · 4 states · United States", "States / Provinces": "Texas, Washington, Oregon, California" });
    await prisma.job.update({ where: { id: ids["Rita Job"] }, data: { states: ["TX"] } });
  });
  it("stops when cancelled, and survives a malformed snapshot", async () => {
    const aborted = AbortSignal.abort();
    await expect(buildExport(root(), { module: "jobs", format: "csv", scope: "all", params: {} }, "UTC", aborted)).rejects.toThrow("cancelled");
    const a = await prisma.application.findUniqueOrThrow({ where: { id: ids["bob-rita"] } });
    await prisma.application.update({ where: { id: a.id }, data: { candidateSnapshot: { firstName: "x", professionalTitle: 5, totalExperienceYears: { odd: 1 } } } });
    for (const format of ["csv", "xlsx"] as const) expect((await build(root(), "applications", {}, "all", format)).count).toBe(4);
    await prisma.application.update({ where: { id: a.id }, data: { candidateSnapshot: a.candidateSnapshot as Prisma.InputJsonValue } });
  });
  it("refuses without the export permission or the list's permission", async () => {
    await expect(build(ctxFor("rita", SYSTEM_ROLES.RECRUITER.permissions), "jobs")).rejects.toThrow(ForbiddenError);
    await expect(build(ctxFor("root", ALL_PERMISSIONS.filter((p) => p !== P.JOB_EXPORT)), "jobs")).rejects.toThrow(ForbiddenError);
    await expect(build(rita(P.CASE_FILE_VIEW), "case-files")).rejects.toThrow(ForbiddenError);
    await expect(build(rita(P.APPLICATION_VIEW), "applications")).rejects.toThrow(ForbiddenError);
    await expect(build(rita(P.APPLICATION_EXPORT), "applications")).rejects.toThrow(ForbiddenError);
  });
  it("keeps to the user's jobs and applications", async () => {
    expect((await rows(rita(), "jobs")).map((r) => r["Job Title"])).toEqual(["Rita Job"]);
    expect((await rows(rita(), "case-files")).map((r) => r["Job Title"])).toEqual(["Rita Job"]);
    // Her job's applications, and the one assigned to her on someone else's job (with that job's ID, title and case file only).
    const apps = await rows(rita(), "applications");
    expect(apps.map((r) => r["Candidate Name"].split(" ")[0]).sort()).toEqual(["Alice", "Bob", "Dora"]);
    await expect(build(rita(), "jobs", { q: "Remote" })).rejects.toThrow("There are no jobs to export.");
    await expect(build(rita(), "jobs", { status: "DRAFT" })).rejects.toThrow(AppError);
  });
  it("has no source column, search or filter without client.view", async () => {
    const ctx = rita(P.CLIENT_VIEW);
    for (const m of ["jobs", "case-files", "applications"] as const) {
      const text = Buffer.concat((await build(ctx, m)).chunks).toString();
      expect(text.split("\r\n")[0]).not.toContain("Source");
      expect(text).not.toContain("Acme");
    }
    expect(await rows(ctx, "jobs", { client: "none" })).toHaveLength(1); // ignored, so it can't reveal which jobs have a source
    await expect(build(ctx, "applications", { q: "acme" })).rejects.toThrow("There are no applications");
  });
  it("exports every page in order, without repeats or gaps", async () => {
    await prisma.job.createMany({ data: Array.from({ length: 2_345 }, (_, i) => ({ title: `Bulk ${i}`, description: "x", country: "US" as const, workArrangement: "REMOTE" as const, employmentType: "FULL_TIME" as const, createdById: users.root.id, createdAt: new Date(Date.UTC(2025, 0, 1) + Math.floor(i / 3) * 1000) })) });
    const exported = (await rows(root(), "jobs", { q: "Bulk" })).map((r) => r["Job ID"]);
    const expected = (await prisma.job.findMany({ where: { title: { startsWith: "Bulk" } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { displayId: true } })).map((j) => j.displayId);
    expect(exported).toEqual(expected);
    expect(new Set(exported).size).toBe(2_345);
    expect(readXlsx((await build(root(), "jobs", { q: "Bulk" }, "filtered", "xlsx")).chunks).map((r) => r["Job ID"])).toEqual(expected);
  });
});
