import type { PrismaClient } from "@prisma/client";
import {
  ALL_PERMISSIONS,
  PERMISSION_DESCRIPTIONS,
  SYSTEM_ROLES,
  type Permission,
  type SystemRoleKey,
} from "@/modules/access-control/permissions";

/**
 * Makes the database permission catalogue and built-in roles match the code.
 * Idempotent; run by the seed and the create-super-admin script after deploys.
 * Custom roles are never modified.
 */
export async function syncRolesAndPermissions(prisma: PrismaClient): Promise<void> {
  for (const code of ALL_PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code },
      update: { description: PERMISSION_DESCRIPTIONS[code] },
      create: { code, description: PERMISSION_DESCRIPTIONS[code] },
    });
  }
  // Remove permissions that no longer exist in the catalogue (cascades from roles).
  await prisma.permission.deleteMany({ where: { code: { notIn: ALL_PERMISSIONS } } });
  const permissions = await prisma.permission.findMany();
  const idByCode = new Map(permissions.map((p) => [p.code, p.id]));

  for (const key of Object.keys(SYSTEM_ROLES) as SystemRoleKey[]) {
    const def = SYSTEM_ROLES[key];
    const role = await prisma.role.upsert({
      where: { key },
      update: { name: def.name, description: def.description, isSystem: true },
      create: { key, name: def.name, description: def.description, isSystem: true },
    });
    const before = (await prisma.rolePermission.findMany({ where: { roleId: role.id }, select: { permission: { select: { code: true } } } })).map((r) => r.permission.code);
    await prisma.$transaction([
      prisma.rolePermission.deleteMany({ where: { roleId: role.id } }),
      prisma.rolePermission.createMany({
        data: def.permissions.map((code) => ({ roleId: role.id, permissionId: idByCode.get(code)! })),
      }),
    ]);
    const added = def.permissions.filter((c) => !before.includes(c));
    const removed = before.filter((c) => !(def.permissions as string[]).includes(c));
    // Not when the role is new. (Run from the command line, so there is no signed-in user.)
    if (before.length && (added.length || removed.length)) {
      const description = `Reset the permissions of built-in role ${def.name} to its defaults: ${added.length} added, ${removed.length} removed`;
      await prisma.auditLog
        .create({
          data: {
            actorName: "Command line", actorRoles: ["System"], module: "roles", action: "PERMISSION_CHANGE", status: "SUCCESS", entityId: role.id, recordName: def.name,
            description, searchText: `Command line ${def.name} ${description}`,
            changes: [
              ...(added.length ? [{ field: "Permissions added", before: null, after: added.map((c) => PERMISSION_DESCRIPTIONS[c]).join(", ") }] : []),
              ...(removed.length ? [{ field: "Permissions removed", before: removed.map((c) => PERMISSION_DESCRIPTIONS[c as Permission] ?? c).join(", "), after: null }] : []),
            ],
          },
        })
        .catch((error) => console.warn("Could not record the permission reset in the audit logs", error instanceof Error ? error.message : error));
    }
  }
}
