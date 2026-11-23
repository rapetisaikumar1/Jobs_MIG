/** Audit logs against a real PostgreSQL database: what is recorded, who can read it, and that it can't be changed. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ fail: false, calls: [] as unknown[] }));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: () => ({
    auth: {
      admin: {
        createUser: async () => (auth.fail ? { data: {}, error: { message: "nope" } } : { data: { user: { id: crypto.randomUUID() } }, error: null }),
        updateUserById: async (...args: unknown[]) => (auth.calls.push(args), auth.fail ? { error: { message: "nope" } } : { error: null }),
        deleteUser: async () => ({}),
      },
    },
  }),
}));
// The signed-in user for failure entries (there is no request or session in these tests).
const session = vi.hoisted(() => ({ staff: null as unknown, auth: null as unknown }));
vi.mock("@/modules/access-control/context", () => ({ getStaffContextStrict: async () => session.staff }));
vi.mock("@/modules/auth/session", () => ({ getCandidateContextStrict: async () => null, getAuthUser: async () => null, getAuthUserStrict: async () => session.auth }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));

import { Prisma, type AuditLog, type User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runAction } from "@/lib/action";
import { AppError, fail, ForbiddenError, ok, validationFailure } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { ALL_PERMISSIONS, PERMISSIONS as P, resolvePermissions, SYSTEM_ROLES, type Permission } from "@/modules/access-control/permissions";
import { createStaffUser, deleteRole, saveRole, setStaffUserActive, setStaffUserPassword, updateStaffUser } from "@/modules/access-control/admin-service";
import { syncRolesAndPermissions } from "@/modules/access-control/sync";
import { addApplicationNote, assignApplicationRecruiter, updateApplicationStatus } from "@/modules/applications/service";
import { recordFailedLogin, recordLogin, recordPasswordResetRequest, recordRefusedLogin } from "@/modules/audit/auth-events";
import { auditFilterOptions, exportAuditLogs, listAuditLogs, parseAuditFilters } from "@/modules/audit/queries";
import { recordAudit, recordFailure, staffActor } from "@/modules/audit/record";
import { ensureCandidateAccount } from "@/modules/auth/provisioning";
import { candidateSelfProfileSchema } from "@/modules/candidates/schemas";
import { profileToFormValues } from "@/modules/candidates/form-values";
import { updateOwnProfile } from "@/modules/candidates/service";
import { createClient, deleteClient, setClientActive, updateClient } from "@/modules/clients/service";
import { EMPTY_JOB } from "@/modules/jobs/form-values";
import { jobSchema } from "@/modules/jobs/schemas";
import { changeJobStatus, createJob, updateJob } from "@/modules/jobs/service";
import { z } from "zod";

const enabled = !!process.env.TEST_DATABASE_URL;
let superUser: User, adminUser: User, rita: User;
let roleIds: Record<string, string>;

function ctxFor(user: User, permissions: Permission[], roleNames: string[], isSuperAdmin = false): StaffContext {
  const set = resolvePermissions([permissions]);
  return { user, permissions: set, roleKeys: [], roleNames, isSuperAdmin, can: (p) => set.has(p) };
}
const root = () => ctxFor(superUser, ALL_PERMISSIONS, ["Super Admin"], true);
const admin = () => ctxFor(adminUser, SYSTEM_ROLES.ADMIN.permissions, ["Admin"]);
const recruiter = (...extra: Permission[]) => ctxFor(rita, [...SYSTEM_ROLES.RECRUITER.permissions, ...extra], ["Recruiter"]);

const job = (over: Record<string, unknown> = {}) => jobSchema.parse({
  ...EMPTY_JOB, title: "Data Engineer", description: "Long description.", requiredSkills: ["SQL"], preferredSkills: [], country: "CA", states: ["ON"], city: "Toronto", minExperience: "2", maxExperience: "5", ...over,
});
/** Only possible as the table's owner with its protection switched off; the app never does this. */
async function unlocked(fn: () => Promise<unknown>) {
  await prisma.$executeRawUnsafe(`ALTER TABLE audit_logs DISABLE TRIGGER USER`);
  try { await fn(); } finally {
    for (const t of ["audit_logs_no_change", "audit_logs_no_truncate"]) await prisma.$executeRawUnsafe(`ALTER TABLE audit_logs ENABLE ALWAYS TRIGGER ${t}`);
  }
}
const logs = () => prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } });
const brief = (rows: AuditLog[]) => rows.map((r) => `${r.module}:${r.action}:${r.status}`).sort();
const read = (ctx: StaffContext, params: Record<string, string> = {}, page = 1, pageSize = 100) =>
  listAuditLogs(ctx, parseAuditFilters(params, ctx), { page, pageSize, timeZone: "UTC" });

describe.skipIf(!enabled)("audit logs (PostgreSQL)", () => {
  beforeAll(async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_logs')`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    await syncRolesAndPermissions(prisma);
    roleIds = Object.fromEntries((await prisma.role.findMany()).map((r) => [r.key, r.id]));
    const make = (email: string, firstName: string, key: string) =>
      prisma.user.create({ data: { id: crypto.randomUUID(), email, firstName, lastName: "Staff", type: "STAFF", roles: { create: { roleId: roleIds[key] } } } });
    superUser = await make("root@staff.test", "Root", "SUPER_ADMIN");
    adminUser = await make("ada@staff.test", "Ada", "ADMIN");
    rita = await make("rita@staff.test", "Rita", "RECRUITER");
  });
  beforeEach(async () => {
    auth.fail = false;
    session.staff = null;
    session.auth = null;
    await unlocked(() => prisma.auditLog.deleteMany());
  });

  describe("can't be changed", () => {
    beforeEach(() => recordAudit(prisma, { actor: staffActor(root()), module: "jobs", action: "CREATE", description: "Created job X" }));
    it.each([
      ["update", () => prisma.auditLog.updateMany({ data: { description: "forged" } })],
      ["delete", () => prisma.auditLog.deleteMany()],
      ["raw update", () => prisma.$executeRaw`UPDATE audit_logs SET actor_name = 'x'`],
      ["raw delete", () => prisma.$executeRaw`DELETE FROM audit_logs`],
      ["truncate", () => prisma.$executeRaw`TRUNCATE audit_logs`],
      ["upsert over an existing entry", async () => {
        const [row] = await logs();
        return prisma.$executeRaw`INSERT INTO audit_logs (id, actor_name, module, action, status, description, search_text) VALUES (${row.id}::uuid, 'x', 'x', 'x', 'SUCCESS', 'x', 'x') ON CONFLICT (id) DO UPDATE SET description = 'forged'`;
      }],
    ])("%s is refused by the database", async (_name, attempt) => {
      await expect(attempt()).rejects.toThrow(/append-only/);
      expect((await logs()).map((r) => r.description)).toEqual(["Created job X"]);
    });
    it("is refused in replication mode too", async () => {
      await expect(prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`DELETE FROM audit_logs`;
      })).rejects.toThrow(/append-only|permission denied/);
      expect(await logs()).toHaveLength(1);
    });
    it("has no access at all for the Supabase API roles", async () => {
      const roles = await prisma.$queryRaw<{ rolname: string }[]>`SELECT rolname::text FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')`;
      for (const { rolname } of roles) {
        const [p] = await prisma.$queryRaw<Record<string, boolean>[]>`SELECT has_table_privilege(${rolname}, 'audit_logs', 'SELECT') s, has_table_privilege(${rolname}, 'audit_logs', 'INSERT') i, has_table_privilege(${rolname}, 'audit_logs', 'UPDATE') u, has_table_privilege(${rolname}, 'audit_logs', 'DELETE') d, has_table_privilege(${rolname}, 'audit_logs', 'TRUNCATE') t`;
        expect(Object.values(p), rolname).toEqual([false, false, false, false, false]);
      }
      const [{ relrowsecurity }] = await prisma.$queryRaw<{ relrowsecurity: boolean }[]>`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.audit_logs'::regclass`;
      expect(relrowsecurity).toBe(true);
    });
    it("survives changes to the user and role it names", async () => {
      await prisma.user.update({ where: { id: superUser.id }, data: { firstName: "Renamed" } });
      expect((await logs())[0].actorName).toBe("Root Staff");
      await prisma.user.update({ where: { id: superUser.id }, data: { firstName: "Root" } });
    });
    it("rejects an unknown status", async () => {
      await expect(prisma.auditLog.create({ data: { actorName: "x", module: "x", action: "x", status: "MAYBE", description: "x", searchText: "x" } })).rejects.toThrow();
    });
  });

  describe("records", () => {
    it("jobs and case files, with before and after", async () => {
      const created = await createJob(admin(), job());
      await updateJob(admin(), created.id, job({ title: "Senior Data Engineer", requiredSkills: ["SQL", "Python"], description: "Rewritten secret text." }));
      await updateJob(admin(), created.id, job({ title: "Senior Data Engineer", requiredSkills: ["Python", "SQL"], description: "Rewritten secret text." })); // no change
      await changeJobStatus(admin(), created.id, "publish");
      const rows = await logs();
      expect(brief(rows)).toEqual(["case-files:CREATE:SUCCESS", "jobs:CREATE:SUCCESS", "jobs:STATUS_CHANGE:SUCCESS", "jobs:UPDATE:SUCCESS"]);
      expect(rows.every((r) => r.actorId === adminUser.id && r.actorName === "Ada Staff" && r.actorRoles.join() === "Admin")).toBe(true);
      const update = rows.find((r) => r.action === "UPDATE")!;
      expect(update.changes).toEqual([
        { field: "Title", before: "Data Engineer", after: "Senior Data Engineer" },
        { field: "Description" },
        { field: "Required skills", before: "SQL", after: "Python, SQL" },
      ]);
      expect(JSON.stringify(rows)).not.toContain("Rewritten secret");
      expect(update.recordRef).toBe(created.displayId);
      expect(rows.find((r) => r.action === "STATUS_CHANGE")!.description).toBe(`Changed the status of job ${created.displayId} (Senior Data Engineer) from Draft to Open`);
    });
    it("application status, notes and assignment, without the note's text", async () => {
      const j = await createJob(admin(), job());
      const c = await prisma.candidateProfile.create({ data: { firstName: "Cara", lastName: "Doe", email: "cara@mail.test", country: "CA" } });
      const caseFile = await prisma.caseFile.findUniqueOrThrow({ where: { jobId: j.id } });
      const app = await prisma.application.create({ data: { candidateId: c.id, jobId: j.id, source: "OTHER", candidateSnapshot: {}, folder: { create: { caseFileId: caseFile.id } } } });
      await unlocked(() => prisma.auditLog.deleteMany());
      await updateApplicationStatus(admin(), { applicationId: app.id, status: "INTERVIEW" });
      await addApplicationNote(admin(), app.id, "hush-hush note");
      await assignApplicationRecruiter(admin(), app.id, rita.id);
      await assignApplicationRecruiter(admin(), app.id, rita.id); // no change
      const rows = await logs();
      expect(brief(rows)).toEqual(["applications:ASSIGN:SUCCESS", "applications:NOTE:SUCCESS", "applications:STATUS_CHANGE:SUCCESS"]);
      expect(rows.every((r) => r.recordRef === app.displayId && r.recordName === "Cara Doe")).toBe(true);
      expect(rows.find((r) => r.action === "STATUS_CHANGE")!.changes).toEqual([{ field: "Status", before: "Applied", after: "Interview" }]);
      expect(rows.find((r) => r.action === "ASSIGN")!.changes).toEqual([{ field: "Assigned recruiter", before: null, after: "Rita Staff" }]);
      expect(JSON.stringify(rows)).not.toContain("hush-hush");
    });
    it("sources", async () => {
      const client = await createClient(admin(), { name: "Acme", notes: "private notes" });
      await updateClient(admin(), client.id, { name: "Acme Ltd", contactName: "Wanda", notes: "other notes" });
      await updateClient(admin(), client.id, { name: "Acme Ltd", contactName: "Wanda", notes: "other notes" }); // no change
      await setClientActive(admin(), client.id, false);
      await setClientActive(admin(), client.id, false); // no change
      await setClientActive(admin(), client.id, true);
      await deleteClient(admin(), client.id);
      const rows = await logs();
      expect(rows.map((r) => r.action)).toEqual(["CREATE", "UPDATE", "DEACTIVATE", "ACTIVATE", "DELETE"]);
      expect(rows[1].changes).toEqual([{ field: "Name", before: "Acme", after: "Acme Ltd" }, { field: "Contact name", before: null, after: "Wanda" }, { field: "Notes" }]);
      expect(JSON.stringify(rows)).not.toContain("notes\"");
    });
    it("users: creation, edits, role assignment, activation and passwords, never the password", async () => {
      const u = await createStaffUser(root(), { email: "new@staff.test", firstName: "New", lastName: "Hire", password: "Sup3r-Secret-Pw", roleIds: [roleIds.RECRUITER] });
      await updateStaffUser(root(), { userId: u.id, firstName: "Newer", lastName: "Hire", roleIds: [roleIds.ADMIN] });
      await updateStaffUser(root(), { userId: u.id, firstName: "Newer", lastName: "Hire", roleIds: [roleIds.ADMIN] }); // no change
      await setStaffUserActive(root(), u.id, false);
      await setStaffUserActive(root(), u.id, true);
      await setStaffUserPassword(root(), u.id, "An0ther-Secret-Pw");
      const rows = await logs();
      expect(brief(rows)).toEqual(["users:ACTIVATE:SUCCESS", "users:CREATE:SUCCESS", "users:DEACTIVATE:SUCCESS", "users:PASSWORD_CHANGE:SUCCESS", "users:ROLE_ASSIGN:SUCCESS", "users:UPDATE:SUCCESS"]);
      expect(rows.find((r) => r.action === "ROLE_ASSIGN")!.changes).toEqual([{ field: "Roles", before: "Recruiter", after: "Admin" }]);
      expect(JSON.stringify(rows)).not.toMatch(/Secret/);
      expect(rows.every((r) => r.actorId === superUser.id)).toBe(true); // Super Admins are recorded too
    });
    it("concurrent role edits are each recorded as what they really replaced", async () => {
      const u = await createStaffUser(root(), { email: "race@staff.test", firstName: "Race", lastName: "Case", password: "Sup3r-Secret-Pw", roleIds: [roleIds.RECRUITER] });
      const save = (key: string) => updateStaffUser(root(), { userId: u.id, firstName: "Race", lastName: "Case", roleIds: [roleIds[key]] });
      await Promise.allSettled([save("ADMIN"), save("RECRUITER"), save("SUPER_ADMIN"), save("RECRUITER"), save("ADMIN")]);
      const steps = (await logs()).filter((r) => r.action === "ROLE_ASSIGN").map((r) => (r.changes as { before: string; after: string }[])[0]);
      let role = "Recruiter";
      for (const s of steps) { expect(s.before).toBe(role); role = s.after; }
      const now = await prisma.userRole.findMany({ where: { userId: u.id }, include: { role: true } });
      expect(now.map((r) => r.role.name)).toEqual([role]);
    });
    it("compares roles by id, so a role named like two others can't hide a change", async () => {
      const odd = await prisma.role.create({ data: { name: "Admin, Recruiter" } });
      const u = await createStaffUser(root(), { email: "odd@staff.test", firstName: "Odd", lastName: "One", password: "Sup3r-Secret-Pw", roleIds: [roleIds.ADMIN, roleIds.RECRUITER] });
      await updateStaffUser(root(), { userId: u.id, firstName: "Odd", lastName: "One", roleIds: [odd.id] });
      expect((await logs()).filter((r) => r.action === "ROLE_ASSIGN")).toHaveLength(1);
    });
    it("permission resets by the command-line sync", async () => {
      const p = await prisma.permission.findUniqueOrThrow({ where: { code: P.AUDIT_LOG_VIEW_ALL } });
      await prisma.rolePermission.create({ data: { roleId: roleIds.RECRUITER, permissionId: p.id } });
      await syncRolesAndPermissions(prisma);
      await syncRolesAndPermissions(prisma); // nothing to reset
      const rows = await logs();
      expect(rows.map((r) => [r.actorName, r.recordName, r.action])).toEqual([["Command line", "Recruiter", "PERMISSION_CHANGE"]]);
      expect(JSON.stringify(rows[0].changes)).toContain("View the audit logs of everyone");
    });
    it("roles and permission changes", async () => {
      const role = await saveRole(root(), null, { name: "Sourcer", permissions: ["job.create"] });
      await saveRole(root(), role.id, { name: "Sourcer", description: "Finds people", permissions: ["job.create", "application.view"] });
      await saveRole(root(), role.id, { name: "Sourcer", description: "Finds people", permissions: ["application.view"] });
      await saveRole(root(), role.id, { name: "Sourcer", description: "Finds people", permissions: ["application.view"] }); // no change
      await deleteRole(root(), role.id);
      const rows = await logs();
      expect(brief(rows)).toEqual(["roles:CREATE:SUCCESS", "roles:DELETE:SUCCESS", "roles:PERMISSION_CHANGE:SUCCESS", "roles:PERMISSION_CHANGE:SUCCESS", "roles:UPDATE:SUCCESS"]);
      const changes = rows.filter((r) => r.action === "PERMISSION_CHANGE").map((r) => r.changes);
      expect(changes).toEqual([[{ field: "Permissions added", before: null, after: "View applications" }], [{ field: "Permissions removed", before: "Create jobs", after: null }]]);
    });
    it("candidate accounts and profile edits, with field names only", async () => {
      const id = crypto.randomUUID();
      const user = await ensureCandidateAccount({ id, email: "cand@mail.test", email_confirmed_at: "2026-01-01", user_metadata: { account_type: "candidate", first_name: "Cleo", last_name: "Ray", phone: "+14165550123", country: "CA" } } as never);
      await ensureCandidateAccount({ id, email: "cand@mail.test" } as never); // already there
      const profile = await prisma.candidateProfile.findUniqueOrThrow({ where: { userId: user!.id }, include: { skills: { include: { skill: true } } } });
      const input = candidateSelfProfileSchema.parse({ ...profileToFormValues(profile as never), phone: "+12065550188", city: "Hidden City", primarySkills: ["Go"] });
      await updateOwnProfile(profile.id, input);
      const rows = await logs();
      expect(brief(rows)).toEqual(["candidates:CREATE:SUCCESS", "candidates:UPDATE:SUCCESS"]);
      expect(rows.every((r) => r.actorId === id && r.actorRoles.join() === "Candidate")).toBe(true);
      expect((rows[1].changes as { field: string }[]).map((c) => c.field)).toEqual(expect.arrayContaining(["Phone", "Location", "Skills"]));
      expect(JSON.stringify(rows)).not.toMatch(/Hidden City|2065550188|4165550123/);
    });
    it("sign-ins: success, refused and failed, without naming anyone as signed in when nobody was", async () => {
      await recordLogin(rita.id, "staff");
      await recordRefusedLogin(rita.id, "candidate", "Staff accounts can't sign in to the job portal.");
      await recordFailedLogin("rita@staff.test", "staff", "Incorrect email or password.");
      await recordFailedLogin("nobody@nowhere.test", "staff", "Incorrect email or password.");
      await recordPasswordResetRequest("rita@staff.test");
      await recordPasswordResetRequest("nobody@nowhere.test"); // no account: not recorded
      const rows = await logs();
      expect(rows.map((r) => [r.actorName, r.action, r.status, r.recordRef])).toEqual([
        ["Rita Staff", "LOGIN", "SUCCESS", "rita@staff.test"],
        ["Rita Staff", "LOGIN", "FAILED", "rita@staff.test"],
        ["Not signed in", "LOGIN", "FAILED", "rita@staff.test"],
        ["Not signed in", "LOGIN", "FAILED", "n***@nowhere.test"],
        ["Not signed in", "PASSWORD_RESET_REQUEST", "SUCCESS", "rita@staff.test"],
      ]);
      expect(rows[2].actorId).toBeNull();
      expect(rows[2].entityId).toBe(rita.id);
    });
    it("keeps the change and its entry together: if one can't be saved, neither is", async () => {
      const before = await prisma.job.count();
      await prisma.$executeRawUnsafe(`ALTER TABLE audit_logs ADD CONSTRAINT tmp_refuse CHECK (module <> 'jobs')`);
      try {
        await expect(createJob(admin(), job({ title: "Never saved" }))).rejects.toThrow();
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE audit_logs DROP CONSTRAINT tmp_refuse`);
      }
      expect(await prisma.job.count()).toBe(before);
      // And a change that fails leaves no "success" behind.
      const j = await createJob(admin(), job());
      await unlocked(() => prisma.auditLog.deleteMany());
      await expect(changeJobStatus(admin(), j.id, "reopen")).rejects.toThrow(AppError);
      expect(await logs()).toEqual([]);
    });
    it("cleans and limits what it stores", async () => {
      await recordAudit(prisma, { actor: { id: null, name: "x".repeat(500), email: null, roles: [] }, module: "jobs", action: "CREATE", description: `a\u0000b${"z".repeat(998)}🚀🚀`, recordName: "y".repeat(299) + "🚀" });
      const [row] = await logs();
      expect(row.actorName).toHaveLength(200);
      expect(row.description.startsWith("ab")).toBe(true);
      expect(row.description.length).toBeLessThanOrEqual(1000);
    });
  });

  describe("failures", () => {
    const intent = { by: "staff" as const, module: "jobs" as const, action: "UPDATE" as const, attempt: "update a job" };
    it("records the signed-in user's failed actions with the reason", async () => {
      session.staff = admin();
      const j = await createJob(admin(), job());
      await unlocked(() => prisma.auditLog.deleteMany());
      await runAction(async () => { throw new AppError("The deadline has passed."); }, { ...intent, entityId: j.id });
      await runAction(async () => { throw new Error("db password=hunter2 leaked"); }, { ...intent, entityId: "not-a-uuid" });
      await runAction(async () => fail("Nope."), intent);
      const rows = await logs();
      expect(rows.map((r) => [r.status, r.description, r.reason, r.recordRef])).toEqual([
        ["FAILED", "Tried to update a job", "The deadline has passed.", j.displayId],
        ["FAILED", "Tried to update a job", "Something went wrong. Please try again.", null],
        ["FAILED", "Tried to update a job", "Nope.", null],
      ]);
      expect(rows[0].actorId).toBe(adminUser.id);
      expect(JSON.stringify(rows)).not.toContain("hunter2");
    });
    it("doesn't record form validation messages, successes or anonymous calls", async () => {
      session.staff = admin();
      await runAction(async () => validationFailure(z.object({ a: z.string() }).safeParse({}).error!), intent);
      await runAction(async () => ok(undefined), intent);
      session.staff = null;
      await runAction(async () => { throw new ForbiddenError(); }, intent);
      expect(await logs()).toEqual([]);
    });
    it("a refused attempt doesn't reveal the record in the user's own log, but does to those who see all", async () => {
      const j = await createJob(admin(), job({ title: "Confidential Role" }));
      await unlocked(() => prisma.auditLog.deleteMany());
      session.staff = recruiter();
      await runAction(async () => updateJob(recruiter(), j.id, job()).then(() => ok(undefined)), { ...intent, entityId: j.id });
      const own = await read(recruiter(P.AUDIT_LOG_VIEW_OWN));
      expect(own.rows).toHaveLength(1);
      expect(JSON.stringify(own.rows)).not.toMatch(/Confidential|MIG-JOB/);
      expect((await read(recruiter(P.AUDIT_LOG_VIEW_OWN), { q: "confidential" })).total).toBe(0);
      const all = await read(root());
      expect(all.rows[0]).toMatchObject({ recordRef: j.displayId, recordName: "Confidential Role", status: "FAILED", reason: "You do not have access to this job." });
    });
    it("failures say which record only when the user may see it", async () => {
      const j = await createJob(admin(), job());
      const c = await prisma.candidateProfile.create({ data: { firstName: "Hidden", lastName: "Person", email: "hidden@mail.test", country: "CA" } });
      const cf = await prisma.caseFile.findUniqueOrThrow({ where: { jobId: j.id } });
      const app = await prisma.application.create({ data: { candidateId: c.id, jobId: j.id, source: "OTHER", candidateSnapshot: {}, folder: { create: { caseFileId: cf.id } } } });
      const portal = await prisma.user.create({ data: { id: crypto.randomUUID(), email: "portal-hidden@mail.test", firstName: "Hidden", lastName: "Portal", type: "CANDIDATE" } });
      await unlocked(() => prisma.auditLog.deleteMany());
      // May note and change status, but not see applications.
      session.staff = ctxFor(adminUser, [P.JOB_VIEW_ALL, P.APPLICATION_NOTE, P.APPLICATION_UPDATE_STATUS, P.AUDIT_LOG_VIEW_OWN], ["Blind"]);
      const ctx = session.staff as StaffContext;
      await addApplicationNote(ctx, app.id, "x");
      await updateApplicationStatus(ctx, { applicationId: app.id, status: "INTERVIEW" });
      await recordFailure({ by: "staff", module: "applications", action: "STATUS_CHANGE", attempt: "x", entityId: app.id }, "The application already has this status.");
      // A user manager guessing at a candidate's account id.
      session.staff = ctxFor(adminUser, [P.USER_MANAGE, P.AUDIT_LOG_VIEW_OWN], ["Manager"]);
      await recordFailure({ by: "staff", module: "users", action: "UPDATE", attempt: "x", entityId: portal.id }, "User not found.");
      await recordFailure({ by: "staff", module: "users", action: "UPDATE", attempt: "x", entityId: rita.id.toUpperCase() }, "Nope.");
      const own = JSON.stringify((await read(session.staff as StaffContext)).rows);
      expect(own).not.toMatch(/Hidden|MIG-APP|portal-hidden/);
      expect(own).toContain("rita@staff.test");
      expect(JSON.stringify((await read(root())).rows)).toContain(app.displayId); // filled in for those who see everything
    });
    it("keeps only valid ids from the browser", async () => {
      session.staff = admin();
      for (const entityId of ["evil ".repeat(5000), "a\u0000b", "\uD83D", { x: 1 }, 5, null]) await recordFailure({ ...intent, entityId }, "r");
      const rows = await logs();
      expect(rows).toHaveLength(6);
      expect(rows.every((r) => r.entityId === null && r.searchText.length < 300)).toBe(true);
    });
    it("records someone signed in with the wrong kind of account, from their session", async () => {
      const user = await prisma.user.create({ data: { id: crypto.randomUUID(), email: "sneaky@mail.test", firstName: "Sneaky", lastName: "Cand", type: "CANDIDATE" } });
      session.auth = { id: user.id };
      await runAction(async () => { throw new ForbiddenError(); }, intent);
      expect((await logs())[0]).toMatchObject({ actorId: user.id, actorName: "Sneaky Cand", actorRoles: ["Candidate"], status: "FAILED" });
    });
    it("caps one user's failures, never other users' or successes", async () => {
      session.staff = ctxFor({ ...rita, id: crypto.randomUUID() }, [], ["x"]);
      for (let i = 0; i < 40; i++) await recordFailure(intent, "r");
      expect(await logs()).toHaveLength(30);
      session.staff = root();
      await recordFailure(intent, "r");
      await recordAudit(prisma, { actor: staffActor(session.staff as StaffContext), module: "jobs", action: "CREATE", description: "d" });
      expect(await logs()).toHaveLength(32);
    });
    it("a logging problem never breaks the request", async () => {
      session.staff = { user: { id: "not-a-uuid" }, roleNames: null };
      await expect(recordFailure(intent, "x")).resolves.toBeUndefined();
      expect(await runAction(async () => fail("still shown"), intent)).toMatchObject({ ok: false, error: "still shown" });
    });
  });

  describe("access and filters", () => {
    const day = (d: string) => new Date(`2026-${d}T12:00:00Z`);
    beforeEach(async () => {
      const row = (id: string | null, name: string, roles: string[], over: Partial<Prisma.AuditLogCreateManyInput>): Prisma.AuditLogCreateManyInput => ({
        actorId: id, actorName: name, actorRoles: roles, module: "jobs", action: "UPDATE", status: "SUCCESS", description: "Updated job", searchText: `${name} ${over.recordRef ?? ""} ${over.description ?? "Updated job"}`, ...over,
      });
      await prisma.auditLog.createMany({
        data: [
          row(superUser.id, "Root Staff", ["Super Admin"], { createdAt: day("01-10"), recordRef: "MIG-JOB-000001" }),
          row(adminUser.id, "Ada Staff", ["Admin"], { createdAt: day("02-10"), module: "sources", action: "CREATE", description: "Created source 100%_Real" }),
          row(rita.id, "Rita Staff", ["Recruiter", "Sourcer"], { createdAt: day("03-10"), module: "applications", action: "NOTE", recordRef: "MIG-APP-000009", description: "Added an internal note" }),
          row(rita.id, "Rita Staff", ["Recruiter"], { createdAt: day("04-10"), status: "FAILED", description: "Tried to update a job", reason: "No." }),
          row(null, "Not signed in", [], { createdAt: day("05-10"), module: "auth", action: "LOGIN", status: "FAILED", recordRef: "rita@staff.test", description: "Failed sign-in as rita@staff.test" }),
        ],
      });
    });
    const names = async (ctx: StaffContext, params: Record<string, string> = {}) => (await read(ctx, params)).rows.map((r) => r.createdAt.getUTCMonth() + 1);

    it("view all sees everyone, Super Admins included; view own sees only their own; others are refused", async () => {
      expect(await names(root())).toEqual([5, 4, 3, 2, 1]);
      expect(await names(ctxFor(adminUser, [P.AUDIT_LOG_VIEW_ALL], ["Admin"]))).toEqual([5, 4, 3, 2, 1]);
      expect(await names(recruiter(P.AUDIT_LOG_VIEW_OWN))).toEqual([4, 3]);
      expect(await names(ctxFor(adminUser, [P.AUDIT_LOG_VIEW_OWN], ["Admin"]))).toEqual([2]);
      for (const ctx of [admin(), recruiter(), recruiter(P.AUDIT_LOG_EXPORT)]) await expect(read(ctx)).rejects.toThrow(ForbiddenError);
    });
    it("built-in Admin and Recruiter have no audit permissions unless given", () => {
      for (const p of [P.AUDIT_LOG_VIEW_ALL, P.AUDIT_LOG_VIEW_OWN, P.AUDIT_LOG_EXPORT]) {
        expect(SYSTEM_ROLES.SUPER_ADMIN.permissions).toContain(p);
        expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain(p);
        expect(SYSTEM_ROLES.RECRUITER.permissions).not.toContain(p);
      }
    });
    it("view own can't be widened with the user or role filter", async () => {
      const own = recruiter(P.AUDIT_LOG_VIEW_OWN);
      expect(await names(own, { user: superUser.id, role: "Super Admin" })).toEqual([4, 3]);
      const forced = await listAuditLogs(own, { user: superUser.id, oldestFirst: false }, { page: 1, pageSize: 10, timeZone: "UTC" });
      expect(forced.total).toBe(0);
      expect((await read(own, { q: "root" })).total).toBe(0);
      expect(await auditFilterOptions(own)).toEqual({ users: [], roles: [] });
    });
    it("export needs its own permission and is limited the same way", async () => {
      const f = { oldestFirst: false };
      await expect(exportAuditLogs(recruiter(P.AUDIT_LOG_VIEW_OWN), f, "UTC")).rejects.toThrow(ForbiddenError);
      await expect(exportAuditLogs(recruiter(P.AUDIT_LOG_EXPORT), f, "UTC")).rejects.toThrow(ForbiddenError);
      expect(await exportAuditLogs(recruiter(P.AUDIT_LOG_VIEW_OWN, P.AUDIT_LOG_EXPORT), f, "UTC")).toHaveLength(2);
      expect(await exportAuditLogs(root(), f, "UTC")).toHaveLength(5);
    });
    it.each<[string, Record<string, string>, number[]]>([
      ["keyword: user name (and the email in a failed sign-in)", { q: "rita staff" }, [5, 4, 3]],
      ["keyword: record ID, any case", { q: "mig-app-000009" }, [3]],
      ["keyword: description", { q: "internal note" }, [3]],
      ["keyword: wildcards are literal", { q: "100%_" }, [2]],
      ["keyword: lone wildcard", { q: "_" }, [2]],
      ["date from", { from: "2026-04-10" }, [5, 4]],
      ["date to includes the day", { to: "2026-02-10" }, [2, 1]],
      ["date range", { from: "2026-02-10", to: "2026-03-10" }, [3, 2]],
      ["role", { role: "Sourcer" }, [3]],
      ["module", { module: "auth" }, [5]],
      ["action", { action: "CREATE" }, [2]],
      ["status", { status: "FAILED" }, [5, 4]],
      ["combined", { status: "FAILED", role: "Recruiter", module: "jobs" }, [4]],
      ["oldest first", { sort: "oldest" }, [1, 2, 3, 4, 5]],
      ["invalid values are ignored", { from: "0020-01-01", to: "9999-12-31", module: "__proto__", action: "x", status: "MAYBE", user: "1", q: " \u0000 " }, [5, 4, 3, 2, 1]],
      ["half an emoji", { q: `${"x".repeat(99)}🚀` }, []],
    ])("%s", async (_name, params, expected) => expect(await names(root(), params)).toEqual(expected));
    it("user filter", async () => expect(await names(root(), { user: rita.id })).toEqual([4, 3]));
    it("pages without gaps or repeats", async () => {
      const pages = await Promise.all([1, 2, 3].map((p) => read(root(), {}, p, 2)));
      expect(pages.flatMap((p) => p.rows.map((r) => r.createdAt.getUTCMonth() + 1))).toEqual([5, 4, 3, 2, 1]);
      expect(pages.every((p) => p.total === 5)).toBe(true);
    });
    it("links only to sections the viewer can open", async () => {
      const refs = (ctx: StaffContext) => read(ctx).then((r) => r.rows.map((x) => x.href));
      expect(await refs(root())).toEqual([null, null, "/admin/applications/MIG-APP-000009", null, "/admin/jobs/MIG-JOB-000001"]);
      expect((await refs(ctxFor(rita, [P.AUDIT_LOG_VIEW_OWN], [])))).toEqual([null, null]);
    });
  });
});
