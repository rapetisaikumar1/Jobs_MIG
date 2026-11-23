/** Regression tests for defects found in end-to-end testing, against a real PostgreSQL database. */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: () => ({ auth: { admin: { updateUserById: async () => ({ error: null }) } } }) }));

import { prisma } from "@/lib/prisma";
import type { StaffContext } from "@/modules/access-control/context";
import { saveRole, setStaffUserActive, updateStaffUser } from "@/modules/access-control/admin-service";
import { ALL_PERMISSIONS, resolvePermissions } from "@/modules/access-control/permissions";
import { syncRolesAndPermissions } from "@/modules/access-control/sync";
import { listApplications } from "@/modules/applications/queries";
import { getCaseFile, listCaseFiles } from "@/modules/case-files/queries";
import { listClients } from "@/modules/clients/queries";
import { createClient } from "@/modules/clients/service";
import { EMPTY_JOB } from "@/modules/jobs/form-values";
import { getPublicJob, listAdminJobs, listPublicJobs } from "@/modules/jobs/queries";
import { jobSchema } from "@/modules/jobs/schemas";
import { changeJobStatus, createJob } from "@/modules/jobs/service";

const enabled = !!process.env.TEST_DATABASE_URL;
let ctx: StaffContext;
const job = (title: string) => jobSchema.parse({ ...EMPTY_JOB, title, description: "d", requiredSkills: ["SQL"], preferredSkills: [], country: "CA", states: ["ON"], city: "Toronto" });

describe.skipIf(!enabled)("regressions (PostgreSQL)", () => {
  beforeAll(async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_logs')`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    await syncRolesAndPermissions(prisma);
    const user = await prisma.user.create({ data: { id: crypto.randomUUID(), email: "root@staff.test", firstName: "Root", lastName: "Staff", type: "STAFF" } });
    const permissions = resolvePermissions([ALL_PERMISSIONS]);
    ctx = { user, permissions, roleKeys: ["SUPER_ADMIN"], roleNames: ["Super Admin"], isSuperAdmin: true, can: (p) => permissions.has(p) };
  });

  it("a draft that was archived and unarchived is a draft again, never public", async () => {
    const draft = await createJob(ctx, job("Secret draft"));
    await changeJobStatus(ctx, draft.id, "archive");
    expect((await changeJobStatus(ctx, draft.id, "unarchive")).status).toBe("DRAFT");
    expect(await getPublicJob(draft.displayId)).toBeNull();
    // Jobs already left "closed" without ever being published are not public either.
    const left = await createJob(ctx, job("Left over"));
    await prisma.job.update({ where: { id: left.id }, data: { status: "CLOSED", closedAt: new Date() } });
    expect(await getPublicJob(left.displayId)).toBeNull();
  });
  it("a published job still unarchives to closed, keeps its closing date, and stays viewable", async () => {
    const j = await createJob(ctx, job("Real job"));
    await changeJobStatus(ctx, j.id, "publish");
    await changeJobStatus(ctx, j.id, "close");
    const closedAt = new Date("2026-01-05T10:00:00Z");
    await prisma.job.update({ where: { id: j.id }, data: { closedAt } });
    await changeJobStatus(ctx, j.id, "archive");
    const back = await changeJobStatus(ctx, j.id, "unarchive");
    expect([back.status, back.closedAt?.toISOString()]).toEqual(["CLOSED", closedAt.toISOString()]);
    expect((await getPublicJob(j.displayId))?.title).toBe("Real job");
  });
  it("% and _ are ordinary characters in names and searches", async () => {
    await createClient(ctx, { name: "X Alpha" });
    await createClient(ctx, { name: "X_Alpha" });
    await expect(createClient(ctx, { name: "x alpha" })).rejects.toThrow("already exists");
    await saveRole(ctx, null, { name: "Re_ruiter", permissions: [] });
    await expect(saveRole(ctx, null, { name: "RECRUITER", permissions: [] })).rejects.toThrow("already exists");
    const odd = await createJob(ctx, job("100%_done"));
    await changeJobStatus(ctx, odd.id, "publish");
    const person = await prisma.candidateProfile.create({ data: { firstName: "Priya", lastName: "Patel", email: "priya@mail.test", country: "US" } });
    await prisma.application.create({ data: { candidateId: person.id, jobId: odd.id, source: "OTHER", candidateSnapshot: {}, folder: { create: { caseFileId: odd.caseFile!.id } } } });
    for (const q of ["%", "_"]) {
      expect((await listAdminJobs(ctx, { q }, 1)).jobs.map((x) => x.title)).toEqual(["100%_done"]);
      expect((await listCaseFiles(ctx, { q }, 1)).total).toBe(1);
      expect((await listPublicJobs({ q }, 1)).jobs.map((x) => x.title)).toEqual(["100%_done"]);
      expect((await listPublicJobs({ location: q }, 1)).total).toBe(0);
    }
    expect((await listClients(ctx, { q: "_" }, 1)).clients.map((c) => c.name)).toEqual(["X_Alpha"]);
    expect((await listApplications(ctx, { q: "%" }, 1)).total).toBe(1); // on the job "100%_done"
  });
  it("a case file's folders can be searched by full name", async () => {
    const j = await prisma.job.findFirstOrThrow({ where: { title: "100%_done" }, include: { caseFile: true } });
    const found = async (q: string) => (await getCaseFile(ctx, j.displayId, q))!.total;
    expect([await found("Priya Patel"), await found("patel priya"), await found("Priya"), await found("Priya Smith"), await found("%")]).toEqual([1, 1, 1, 0, 0]);
  });
  it("two Super Admins demoted or deactivated at the same moment can't leave none", async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { key: "SUPER_ADMIN" } });
    const recruiter = await prisma.role.findUniqueOrThrow({ where: { key: "RECRUITER" } });
    for (let round = 0; round < 5; round++) {
      await prisma.userRole.deleteMany({ where: { roleId: role.id } });
      const pair = await Promise.all(["a", "b"].map((n) => prisma.user.create({ data: { id: crypto.randomUUID(), email: `${n}${round}@staff.test`, firstName: n, lastName: "Super", type: "STAFF", roles: { create: { roleId: role.id } } } })));
      await Promise.allSettled([
        updateStaffUser(ctx, { userId: pair[0].id, firstName: "a", lastName: "Super", roleIds: [recruiter.id] }),
        round % 2 ? setStaffUserActive(ctx, pair[1].id, false) : updateStaffUser(ctx, { userId: pair[1].id, firstName: "b", lastName: "Super", roleIds: [recruiter.id] }),
      ]);
      expect(await prisma.user.count({ where: { isActive: true, roles: { some: { roleId: role.id } } } })).toBe(1);
    }
  });
  it("applications assigned on someone else's job don't link to pages the user can't open", async () => {
    const rita = await prisma.user.create({ data: { id: crypto.randomUUID(), email: "rita@staff.test", firstName: "Rita", lastName: "R", type: "STAFF" } });
    const app = await prisma.application.findFirstOrThrow();
    await prisma.application.update({ where: { id: app.id }, data: { assignedRecruiterId: rita.id } });
    const held = resolvePermissions([["application.view", "case_file.view"]]);
    const own: StaffContext = { ...ctx, user: rita, permissions: held, isSuperAdmin: false, can: (p) => held.has(p) };
    expect((await listApplications(own, {}, 1)).rows.map((r) => r.job.canOpen)).toEqual([false]);
    expect((await listApplications(ctx, {}, 1)).rows.every((r) => r.job.canOpen)).toBe(true);
  });
});
