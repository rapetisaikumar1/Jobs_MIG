/** The internal, optional End Client of a job, against a real PostgreSQL database. */
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import type { StaffContext } from "@/modules/access-control/context";
import { ALL_PERMISSIONS, PERMISSIONS as P, resolvePermissions } from "@/modules/access-control/permissions";
import { syncRolesAndPermissions } from "@/modules/access-control/sync";
import { getApplicationFolder, getOwnApplication, listApplications, listOwnApplications } from "@/modules/applications/queries";
import { getCaseFile, listCaseFiles } from "@/modules/case-files/queries";
import { listClientJobs } from "@/modules/clients/queries";
import { buildExport } from "@/modules/export/service";
import { EMPTY_JOB, jobToFormValues } from "@/modules/jobs/form-values";
import { getAdminJob, getPublicJob, listAdminJobs, listHomepageJobs, listPublicJobs, suggestPublicJobs } from "@/modules/jobs/queries";
import { jobSchema } from "@/modules/jobs/schemas";
import { changeJobStatus, createJob, updateJob } from "@/modules/jobs/service";
import { parseSearchRequest } from "@/modules/search/filters";
import { searchAll, searchQuick } from "@/modules/search/queries";
import { readCsv } from "../support/xlsx-reader";

const enabled = !!process.env.TEST_DATABASE_URL;
const SECRET = "Zephyrine Bank & Trust";
let root: StaffContext, blind: StaffContext, owner: StaffContext;
const job = (over: Record<string, unknown> = {}) =>
  jobSchema.parse({ ...EMPTY_JOB, title: "Platform Engineer", description: "Build things.", requiredSkills: ["Go"], preferredSkills: [], country: "CA", states: ["ON"], city: "Toronto", ...over });
const run = async (ctx: StaffContext, params: Record<string, string>) =>
  Object.fromEntries((await searchAll(ctx, parseSearchRequest(params, ctx.can), { timeZone: "UTC", page: 1, pageSize: 20, preview: 20 })).groups.filter((g) => g.total).map((g) => [g.module, g.total]));

describe.skipIf(!enabled)("end client (PostgreSQL)", () => {
  let id = "", displayId = "", appId = "", candidateId = "";
  beforeAll(async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_logs')`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    await syncRolesAndPermissions(prisma);
    const make = async (email: string, permissions: typeof ALL_PERMISSIONS): Promise<StaffContext> => {
      const user = await prisma.user.create({ data: { id: crypto.randomUUID(), email, firstName: email[0], lastName: "Staff", type: "STAFF" } });
      const set = resolvePermissions([permissions]);
      return { user, permissions: set, roleKeys: [], roleNames: ["R"], isSuperAdmin: false, can: (p) => set.has(p) };
    };
    root = await make("root@staff.test", ALL_PERMISSIONS);
    blind = await make("blind@staff.test", ALL_PERMISSIONS.filter((p) => p !== P.CLIENT_VIEW));
    owner = await make("owner@staff.test", [P.SEARCH_GLOBAL, P.CLIENT_VIEW, P.APPLICATION_VIEW, P.CASE_FILE_VIEW, P.JOB_EXPORT]);
    const created = await createJob(root, job({ endClient: `  ${SECRET}  ` }));
    id = created.id;
    displayId = created.displayId;
    await changeJobStatus(root, id, "publish");
    const c = await prisma.candidateProfile.create({ data: { firstName: "Ann", lastName: "Lee", email: "ann@mail.test", country: "CA" } });
    candidateId = c.id;
    const app = await prisma.application.create({ data: { candidateId, jobId: id, source: "JOB_PORTAL", assignedRecruiterId: owner.user.id, candidateSnapshot: { firstName: "Ann" }, folder: { create: { caseFileId: created.caseFile!.id } } } });
    appId = app.displayId;
  });

  it("is optional, trimmed and limited", async () => {
    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).endClient).toBe(SECRET);
    expect((await createJob(root, job({ title: "None" }))).endClient).toBeNull();
    expect((await createJob(root, job({ title: "Blank", endClient: "   " }))).endClient).toBeNull();
    expect(jobSchema.safeParse({ ...EMPTY_JOB, title: "x", description: "x", requiredSkills: ["a"], states: ["TX"], city: "y", endClient: "e".repeat(151) }).success).toBe(false);
  });
  it("is separate from the source, edited and cleared on its own, and audited", async () => {
    const acme = await prisma.client.create({ data: { name: "Acme" } });
    const j = await createJob(root, job({ title: "Edit me", clientId: acme.id, endClient: "First" }));
    await updateJob(root, j.id, job({ title: "Edit me", clientId: acme.id, endClient: "Second" }));
    await updateJob(root, j.id, job({ title: "Edit me", clientId: acme.id, endClient: "" }));
    expect(await prisma.job.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({ endClient: null, clientId: acme.id });
    const logs = await prisma.auditLog.findMany({ where: { entityId: j.id, action: "UPDATE" }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => l.changes)).toEqual([[{ field: "End Client", before: "First", after: "Second" }], [{ field: "End Client", before: "Second", after: null }]]);
  });
  it("staff without client.view can't see it, set it or clear it", async () => {
    const j = await createJob(blind, job({ title: "By blind", endClient: "Sneaky" }));
    expect(j.endClient).toBeNull();
    await updateJob(blind, id, job({ endClient: "Changed" }));
    await updateJob(blind, id, job());
    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).endClient).toBe(SECRET);
    const seen = await getAdminJob(blind, displayId);
    expect(seen!.endClient).toBeNull();
    expect(jobToFormValues(seen!).endClient).toBe("");
    const list = await listAdminJobs(blind, {}, 1);
    const quick = await searchQuick(blind, "platform");
    const csv = Buffer.concat((await buildExport(blind, { module: "jobs", format: "csv", scope: "all", params: {} }, "UTC")).chunks).toString();
    expect(JSON.stringify([list, quick])).not.toContain("Zephyrine");
    expect(csv).not.toMatch(/Zephyrine|End Client/);
    expect(await run(blind, { q: "zephyrine" })).toEqual({});
    expect(await run(blind, { q: "platform", endClient: "nothing-like-it" })).toEqual(await run(blind, { q: "platform" })); // filter ignored
    expect((await searchAll(blind, { q: "", filters: { endClient: "nothing-like-it", jobStatus: "PUBLISHED" } }, { timeZone: "UTC", page: 1, pageSize: 5, preview: 5 })).total).toBeGreaterThan(0);
  });
  it("staff with client.view see, search, filter and export it", async () => {
    expect((await getAdminJob(root, displayId))!.endClient).toBe(SECRET);
    expect((await listAdminJobs(root, {}, 1)).jobs.find((j) => j.displayId === displayId)!.endClient).toBe(SECRET);
    expect(await run(root, { q: "zephyrine" })).toEqual({ jobs: 1, "case-files": 1, applications: 1 });
    expect(JSON.stringify(await searchAll(root, parseSearchRequest({ q: "zephyrine" }, root.can), { timeZone: "UTC", page: 1, pageSize: 5, preview: 5 })).match(/End client: Zephyrine/g)).toHaveLength(3);
    expect(await run(root, { endClient: "bank & tr" })).toEqual({ jobs: 1, "case-files": 1, applications: 1, candidates: 1 });
    expect(await run(root, { endClient: "%" })).toEqual({});
    expect(JSON.stringify(await searchQuick(root, "zephyrine"))).toContain(`End client: ${SECRET.replace("&", "&")}`);
    const rows = readCsv((await buildExport(root, { module: "jobs", format: "csv", scope: "all", params: {} }, "UTC")).chunks);
    expect(rows.find((r) => r["Job ID"] === displayId)!["End Client"]).toBe(SECRET);
    expect(Object.keys(rows[0]).slice(2, 4)).toEqual(["Source", "End Client"]);
  });
  it("shows on case files, applications and a source's jobs, from the job, only with client.view", async () => {
    const acme = await prisma.client.create({ data: { name: "Contoso" } });
    await prisma.job.update({ where: { id }, data: { clientId: acme.id } });
    const at = async (ctx: StaffContext) => [
      (await listCaseFiles(ctx, {}, 1)).caseFiles.find((c) => c.job.displayId === displayId)!.job.endClient,
      (await getCaseFile(ctx, displayId, undefined))!.job.endClient,
      (await listApplications(ctx, {}, 1)).rows.find((a) => a.displayId === appId)!.job.endClient,
      (await getApplicationFolder(ctx, appId))!.job.endClient,
    ];
    expect(await at(root)).toEqual([SECRET, SECRET, SECRET, SECRET]);
    expect(await at(blind)).toEqual([null, null, null, null]);
    expect((await listClientJobs(root, acme.id)).map((j) => j.endClient)).toEqual([SECRET]);
    const others = (await listCaseFiles(root, {}, 1)).caseFiles.filter((c) => c.job.displayId !== displayId);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((c) => c.job.endClient === null)).toBe(true);
  });
  it("list searches find it only with client.view, and treat wildcards literally", async () => {
    const totals = async (ctx: StaffContext, q: string) => [(await listAdminJobs(ctx, { q }, 1)).total, (await listCaseFiles(ctx, { q }, 1)).total, (await listApplications(ctx, { q }, 1)).total];
    expect(await totals(root, "zephyrine")).toEqual([1, 1, 1]);
    expect(await totals(blind, "zephyrine")).toEqual([0, 0, 0]);
    expect(await totals(root, "zeph%bank")).toEqual([0, 0, 0]);
  });
  it("is exported with case files and applications only with client.view", async () => {
    for (const module of ["jobs", "case-files", "applications"] as const) {
      const rows = readCsv((await buildExport(root, { module, format: "csv", scope: "all", params: {} }, "UTC")).chunks);
      const headers = Object.keys(rows[0]);
      expect(headers[headers.indexOf("Source") + 1]).toBe("End Client");
      expect(rows.find((r) => r["Job ID"] === displayId)!["End Client"]).toBe(SECRET);
      const hidden = Buffer.concat((await buildExport(blind, { module, format: "csv", scope: "all", params: {} }, "UTC")).chunks).toString();
      expect(hidden).not.toMatch(/Zephyrine|End Client/);
      const filtered = await buildExport(root, { module, format: "csv", scope: "filtered", params: { q: "zephyrine" } }, "UTC");
      expect(filtered.count).toBe(1);
    }
  });
  it("an assigned application shows its job's end client like its source, and nothing else of the job", async () => {
    expect(await run(owner, { q: "zephyrine" })).toEqual({ applications: 1 });
    expect(await run(owner, { endClient: "zephyrine" })).toEqual({ applications: 1, candidates: 1 });
    expect(await run(owner, { endClient: "zephyrine", jobStatus: "PUBLISHED" })).toEqual({});
    expect((await listAdminJobs(owner, { q: "zephyrine" }, 1)).total).toBe(0);
  });
  it("never reaches the job portal", async () => {
    const outputs = await Promise.all([
      getPublicJob(displayId), listPublicJobs({}, 1), listHomepageJobs(), suggestPublicJobs({ q: "platform" }), listOwnApplications(candidateId), getOwnApplication(candidateId, appId),
    ]);
    expect(outputs[0]).not.toBeNull();
    expect(JSON.stringify(outputs)).not.toMatch(/Zephyrine|endClient/i);
    expect((await listPublicJobs({ q: "zephyrine" }, 1)).total).toBe(0);
    expect((await suggestPublicJobs({ q: "zephyrine" })).total).toBe(0);
  });
});
