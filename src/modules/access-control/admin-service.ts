import "server-only";
import { likeText } from "@/lib/utils";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { AppError, ForbiddenError } from "@/lib/action-result";
import type { StaffContext } from "@/modules/access-control/context";
import { ALL_PERMISSIONS, LOCKED_ROLE_KEYS, PERMISSION_DESCRIPTIONS, SYSTEM_ROLE_KEYS, type Permission } from "@/modules/access-control/permissions";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { recordAudit, recordAuditSafely, staffActor, type AuditEntry } from "@/modules/audit/record";
import { fullName } from "@/lib/format";

// ----- Privilege containment -----
// Anyone other than a Super Admin may only hand out, or manage accounts holding, permissions
// they hold themselves. Otherwise a custom role with "user.manage" or "role.manage" could grant
// itself everything (or take over a more privileged account by resetting its password).

const KNOWN_PERMISSIONS = new Set<string>(ALL_PERMISSIONS);

/**
 * True for codes in the current catalogue. The database can still hold codes that were removed
 * from the code (until the permission sync runs); they grant nothing (see resolvePermissions),
 * so they are ignored everywhere rather than compared, displayed or saved.
 */
function isKnownPermission(code: string): code is Permission {
  return KNOWN_PERMISSIONS.has(code);
}

function assertWithinOwnPermissions(ctx: StaffContext, codes: Iterable<string>, message: string) {
  if (ctx.isSuperAdmin) return;
  for (const code of codes) {
    if (isKnownPermission(code) && !ctx.permissions.has(code)) throw new ForbiddenError(message);
  }
}

async function permissionCodesOfUser(userId: string): Promise<string[]> {
  const rows = await prisma.rolePermission.findMany({
    where: { role: { users: { some: { userId } } } },
    select: { permission: { select: { code: true } } },
  });
  return rows.map((r) => r.permission.code);
}

// ----- Audit entries -----

const userRecord = (u: { id: string; email: string; firstName: string; lastName: string }) => ({
  module: "users" as const, entityId: u.id, recordRef: u.email, recordName: fullName(u),
});
const roleRecord = (r: { id: string; name: string }) => ({ module: "roles" as const, entityId: r.id, recordName: r.name });
const list = (names: string[]) => [...names].sort().join(", ");

// ----- Staff users -----

async function validateRoleAssignment(ctx: StaffContext, roleIds: string[]) {
  const roles = await prisma.role.findMany({ where: { id: { in: roleIds } }, include: { permissions: { select: { permission: { select: { code: true } } } } } });
  if (roles.length !== new Set(roleIds).size) throw new AppError("One or more roles no longer exist.");
  if (roles.some((r) => r.key === SYSTEM_ROLE_KEYS.SUPER_ADMIN) && !ctx.isSuperAdmin) {
    throw new ForbiddenError("Only a Super Admin can grant the Super Admin role.");
  }
  assertWithinOwnPermissions(
    ctx,
    roles.flatMap((r) => r.permissions.map((p) => p.permission.code)),
    "You can only assign roles whose permissions you have yourself.",
  );
  return roles;
}

async function assertCanManageAccount(ctx: StaffContext, userId: string) {
  if (ctx.isSuperAdmin) return;
  assertWithinOwnPermissions(ctx, await permissionCodesOfUser(userId), "Only a Super Admin can manage an account with more permissions than your own.");
}

async function countOtherActiveSuperAdmins(excludeUserId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  return db.user.count({
    where: {
      id: { not: excludeUserId },
      type: "STAFF",
      isActive: true,
      roles: { some: { role: { key: SYSTEM_ROLE_KEYS.SUPER_ADMIN } } },
    },
  });
}

/** In a transaction that takes away a Super Admin: two at the same moment can't both be "not the last". */
async function assertNotLastSuperAdmin(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT 1 FROM roles WHERE key = ${SYSTEM_ROLE_KEYS.SUPER_ADMIN} FOR NO KEY UPDATE`;
  if ((await countOtherActiveSuperAdmins(userId, tx)) === 0) throw new AppError("At least one active Super Admin is required.");
}

async function loadStaffTarget(ctx: StaffContext, userId: string) {
  const target = await prisma.user.findFirst({ where: { id: userId, type: "STAFF" }, include: { roles: { include: { role: true } } } });
  if (!target) throw new AppError("User not found.");
  const isSuperAdmin = target.roles.some((r) => r.role.key === SYSTEM_ROLE_KEYS.SUPER_ADMIN);
  return { target, isSuperAdmin };
}

function authErrorMessage(error: { code?: string; message: string }): string {
  if (error.code === "email_exists" || /already been registered/i.test(error.message)) return "A login with this email already exists.";
  if (error.code === "weak_password") return "The password is too weak. Use a longer password with letters and numbers.";
  return `Could not create the login: ${error.message}`;
}

/**
 * Creates an individual staff login directly (no invitation email). The admin sets the
 * initial password; the account is confirmed and can sign in immediately.
 */
export async function createStaffUser(
  ctx: StaffContext,
  input: { email: string; firstName: string; lastName: string; password: string; roleIds: string[] },
) {
  const roles = await validateRoleAssignment(ctx, input.roleIds);
  if (await prisma.user.findUnique({ where: { email: input.email } })) {
    throw new AppError("A user with this email already exists.");
  }

  const { data, error } = await supabaseAdmin().auth.admin.createUser({
    email: input.email,
    password: input.password,
    email_confirm: true,
    user_metadata: { account_type: "staff", first_name: input.firstName, last_name: input.lastName },
  });
  if (error || !data.user) throw new AppError(error ? authErrorMessage(error) : "Could not create the login.");

  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          id: data.user.id,
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          type: "STAFF",
          roles: { create: [...new Set(input.roleIds)].map((roleId) => ({ roleId })) },
        },
      });
      const roleNames = list(roles.map((r) => r.name));
      await recordAudit(tx, {
        actor: staffActor(ctx), ...userRecord(user), action: "CREATE", description: `Created user ${fullName(user)} (${user.email}) with role ${roleNames}`,
        changes: [{ field: "Roles", before: null, after: roleNames }],
      });
      return user;
    });
  } catch (dbError) {
    // Keep Supabase Auth and the application database consistent.
    await supabaseAdmin().auth.admin.deleteUser(data.user.id).catch(() => undefined);
    throw dbError;
  }
}

export async function updateStaffUser(
  ctx: StaffContext,
  input: { userId: string; firstName: string; lastName: string; roleIds: string[] },
) {
  const { target, isSuperAdmin } = await loadStaffTarget(ctx, input.userId);
  if (!ctx.isSuperAdmin && target.id === ctx.user.id) {
    const current = new Set(target.roles.map((r) => r.roleId));
    const next = new Set(input.roleIds);
    if (current.size !== next.size || [...next].some((id) => !current.has(id))) {
      throw new ForbiddenError("You can't change your own roles. Ask a Super Admin.");
    }
  }
  await assertCanManageAccount(ctx, target.id);
  const roles = await validateRoleAssignment(ctx, input.roleIds);
  const remainsSuperAdmin = roles.some((r) => r.key === SYSTEM_ROLE_KEYS.SUPER_ADMIN);
  if (isSuperAdmin && !remainsSuperAdmin) {
    if (target.id === ctx.user.id) throw new AppError("You can't remove the Super Admin role from your own account. Ask another Super Admin to do it.");
    if (!ctx.isSuperAdmin) throw new ForbiddenError("Only a Super Admin can remove the Super Admin role.");
    if (target.isActive && (await countOtherActiveSuperAdmins(target.id)) === 0) {
      throw new AppError("At least one active Super Admin is required.");
    }
  }

  await prisma.$transaction(async (tx) => {
    if (isSuperAdmin && !remainsSuperAdmin && target.isActive) await assertNotLastSuperAdmin(tx, target.id);
    // Locked, then compared: concurrent edits are recorded as what each one really replaced.
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${target.id}::uuid FOR UPDATE`;
    const previous = await tx.user.findUniqueOrThrow({ where: { id: target.id }, include: { roles: { include: { role: true } } } });
    const user = await tx.user.update({ where: { id: target.id }, data: { firstName: input.firstName, lastName: input.lastName } });
    await tx.userRole.deleteMany({ where: { userId: target.id } });
    await tx.userRole.createMany({ data: [...new Set(input.roleIds)].map((roleId) => ({ userId: target.id, roleId })) });

    const actor = staffActor(ctx);
    const entries: AuditEntry[] = [];
    const changes = auditChanges({ "First name": previous.firstName, "Last name": previous.lastName }, { "First name": user.firstName, "Last name": user.lastName });
    if (changes.length) entries.push({ actor, ...userRecord(user), action: "UPDATE", description: `Updated ${changedFields(changes)} of user ${fullName(user)}`, changes });
    const ids = (values: string[]) => [...values].sort().join();
    if (ids(previous.roles.map((r) => r.roleId)) !== ids(roles.map((r) => r.id))) {
      const [before, after] = [list(previous.roles.map((r) => r.role.name)), list(roles.map((r) => r.name))];
      entries.push({
        actor, ...userRecord(user), action: "ROLE_ASSIGN", description: `Changed the roles of user ${fullName(user)} from ${before || "none"} to ${after}`,
        changes: [{ field: "Roles", before: before || null, after }],
      });
    }
    await recordAudit(tx, ...entries);
  });
}

/** Deactivation blocks the account in Supabase Auth (revoking sessions) and in the app. */
export async function setStaffUserActive(ctx: StaffContext, userId: string, active: boolean) {
  if (userId === ctx.user.id) throw new AppError("You cannot change the status of your own account.");
  const { target, isSuperAdmin } = await loadStaffTarget(ctx, userId);
  if (isSuperAdmin && !ctx.isSuperAdmin) throw new ForbiddenError("Only a Super Admin can change a Super Admin account.");
  await assertCanManageAccount(ctx, userId);
  if (!active && isSuperAdmin && (await countOtherActiveSuperAdmins(userId)) === 0) {
    throw new AppError("At least one active Super Admin is required.");
  }

  const { error } = await supabaseAdmin().auth.admin.updateUserById(userId, { ban_duration: active ? "none" : "876000h" });
  if (error) throw new AppError(`Could not update the login: ${error.message}`);
  const save = prisma.$transaction(async (tx) => {
    if (!active && isSuperAdmin) await assertNotLastSuperAdmin(tx, userId);
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const previous = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { isActive: true } });
    await tx.user.update({ where: { id: userId }, data: { isActive: active } });
    // Always recorded: the login itself was just blocked or unblocked.
    const label = (on: boolean) => (on ? "Active" : "Deactivated");
    await recordAudit(tx, {
      actor: staffActor(ctx), ...userRecord(target), action: active ? "ACTIVATE" : "DEACTIVATE", description: `${active ? "Reactivated" : "Deactivated"} user ${fullName(target)}`,
      changes: auditChanges({ Status: label(previous.isActive) }, { Status: label(active) }),
    });
  });
  await save.catch(async (dbError) => {
    // Keep Supabase Auth and the application database consistent.
    await supabaseAdmin().auth.admin.updateUserById(userId, { ban_duration: target.isActive ? "none" : "876000h" }).catch(() => undefined);
    throw dbError;
  });
}

/** Account recovery: an admin sets a new password for a staff user directly. */
export async function setStaffUserPassword(ctx: StaffContext, userId: string, password: string) {
  const { target, isSuperAdmin } = await loadStaffTarget(ctx, userId);
  if (isSuperAdmin && !ctx.isSuperAdmin) throw new ForbiddenError("Only a Super Admin can change a Super Admin's password.");
  await assertCanManageAccount(ctx, userId);
  if (!target.isActive) throw new AppError("Reactivate the user before setting a password.");
  const { error } = await supabaseAdmin().auth.admin.updateUserById(userId, { password });
  if (error) throw new AppError(error.code === "weak_password" ? "The password is too weak." : `Could not set the password: ${error.message}`);
  await recordAuditSafely({ actor: staffActor(ctx), ...userRecord(target), action: "PASSWORD_CHANGE", description: `Set a new password for user ${fullName(target)}` });
}

// ----- Roles -----

export async function saveRole(
  ctx: StaffContext,
  roleId: string | null,
  input: { name: string; description?: string; permissions: string[] },
) {
  if (roleId) {
    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new AppError("Role not found.");
    if (role.key && LOCKED_ROLE_KEYS.includes(role.key)) throw new AppError(`The ${role.name} role cannot be edited.`);
  }
  // Role names must be unique regardless of letter case ("Recruiter" vs "RECRUITER").
  const sameName = await prisma.role.findFirst({
    where: { name: { equals: likeText(input.name.trim()), mode: "insensitive" }, ...(roleId ? { NOT: { id: roleId } } : {}) },
  });
  if (sameName) throw new AppError(`A role named "${sameName.name}" already exists.`);
  const permissions = await prisma.permission.findMany({ where: { code: { in: input.permissions.filter(isKnownPermission) } } });
  assertWithinOwnPermissions(ctx, permissions.map((p) => p.code), "You can only give a role permissions you have yourself.");

  return prisma.$transaction(async (tx) => {
    let before: { name: string; description: string | null; codes: string[] } | null = null;
    if (roleId) {
      await tx.$executeRaw`SELECT 1 FROM roles WHERE id = ${roleId}::uuid FOR UPDATE`;
      const current = await tx.role.findUniqueOrThrow({ where: { id: roleId }, include: { permissions: { select: { permission: { select: { code: true } } } } } });
      before = { name: current.name, description: current.description, codes: current.permissions.map((p) => p.permission.code).filter(isKnownPermission) };
    }
    const role = roleId
      ? await tx.role.update({ where: { id: roleId }, data: { name: input.name, description: input.description ?? null } })
      : await tx.role.create({ data: { name: input.name, description: input.description ?? null } });
    await tx.rolePermission.deleteMany({ where: { roleId: role.id } });
    if (permissions.length) {
      await tx.rolePermission.createMany({ data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })) });
    }

    const actor = staffActor(ctx);
    const codes = permissions.map((p) => p.code).filter(isKnownPermission);
    const describe = (codes: string[]) => list(codes.filter(isKnownPermission).map((c) => PERMISSION_DESCRIPTIONS[c]));
    const entries: AuditEntry[] = [];
    if (!before) {
      entries.push({
        actor, ...roleRecord(role), action: "CREATE", description: `Created role ${role.name} with ${codes.length} permission${codes.length === 1 ? "" : "s"}`,
        changes: codes.length ? [{ field: "Permissions", before: null, after: describe(codes) }] : [],
      });
    } else {
      const changes = auditChanges({ Name: before.name, Description: before.description }, { Name: role.name, Description: role.description });
      if (changes.length) entries.push({ actor, ...roleRecord(role), action: "UPDATE", description: `Updated ${changedFields(changes)} of role ${role.name}`, changes });
      const had = before.codes;
      const added = codes.filter((c) => !had.includes(c));
      const removed = had.filter((c) => !codes.includes(c as Permission));
      if (added.length || removed.length) {
        entries.push({
          actor, ...roleRecord(role), action: "PERMISSION_CHANGE",
          description: `Changed the permissions of role ${role.name}: ${[added.length && `${added.length} added`, removed.length && `${removed.length} removed`].filter(Boolean).join(", ")}`,
          changes: [
            ...(added.length ? [{ field: "Permissions added", before: null, after: describe(added) }] : []),
            ...(removed.length ? [{ field: "Permissions removed", before: describe(removed), after: null }] : []),
          ],
        });
      }
    }
    await recordAudit(tx, ...entries);
    return role;
  });
}

export async function deleteRole(ctx: StaffContext, roleId: string) {
  const role = await prisma.role.findUnique({ where: { id: roleId }, include: { _count: { select: { users: true } } } });
  if (!role) throw new AppError("Role not found.");
  if (role.isSystem) throw new AppError("Built-in roles cannot be deleted.");
  if (role._count.users > 0) {
    const n = role._count.users;
    throw new AppError(`This role is assigned to ${n} user${n === 1 ? "" : "s"}. Remove it from them before deleting it.`);
  }
  await prisma.$transaction(async (tx) => {
    await tx.role.delete({ where: { id: roleId } });
    await recordAudit(tx, { actor: staffActor(ctx), ...roleRecord(role), action: "DELETE", description: `Deleted role ${role.name}` });
  });
  return role;
}

