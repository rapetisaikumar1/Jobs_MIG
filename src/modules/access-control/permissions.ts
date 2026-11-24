// Permission catalogue and built-in roles. Pure module — safe to import anywhere.

export const PERMISSIONS = {
  JOB_VIEW_ALL: "job.view_all",
  JOB_CREATE: "job.create",
  JOB_EDIT: "job.edit",
  JOB_PUBLISH: "job.publish",
  JOB_CLOSE: "job.close",
  JOB_EXPORT: "job.export",
  APPLICATION_VIEW: "application.view",
  APPLICATION_UPDATE_STATUS: "application.update_status",
  APPLICATION_ASSIGN: "application.assign",
  APPLICATION_NOTE: "application.note",
  APPLICATION_EXPORT: "application.export",
  CASE_FILE_VIEW: "case_file.view",
  CASE_FILE_EXPORT: "case_file.export",
  DOCUMENT_VIEW: "document.view",
  USER_MANAGE: "user.manage",
  ROLE_MANAGE: "role.manage",
  ROLE_DELETE: "role.delete",
  CLIENT_VIEW: "client.view",
  CLIENT_MANAGE: "client.manage",
  SEARCH_GLOBAL: "search.global",
  AUDIT_LOG_VIEW_ALL: "audit_log.view_all",
  AUDIT_LOG_VIEW_OWN: "audit_log.view_own",
  AUDIT_LOG_EXPORT: "audit_log.export",
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS = Object.values(PERMISSIONS) as Permission[];

export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  "job.view_all": "See all jobs (otherwise only jobs they created)",
  "job.create": "Create jobs",
  "job.edit": "Edit job details",
  "job.publish": "Publish and re-open jobs",
  "job.close": "Close, archive and unarchive jobs",
  "job.export": "Jobs - Export (Excel or CSV)",
  "application.view": "View applications",
  "application.update_status": "Change application status",
  "application.assign": "Assign a recruiter to an application",
  "application.note": "Add internal notes to applications",
  "application.export": "Applications - Export (Excel or CSV)",
  "case_file.view": "Open job case files and application folders",
  "case_file.export": "Case Files - Export (Excel or CSV)",
  "document.view": "Open and download resumes and documents",
  "user.manage": "Create, edit and deactivate staff users",
  "role.manage": "Create and edit roles",
  "role.delete": "Delete custom roles",
  "client.view": "See sources, and the source and end client of jobs (and their case files and applications)",
  "client.manage": "Create, edit, deactivate and delete sources",
  "search.global": "Use global search (results are limited to what their other permissions allow)",
  "audit_log.view_all": "View the audit logs of everyone",
  "audit_log.view_own": "View the audit logs of their own activity",
  "audit_log.export": "Export the audit logs they can view to CSV",
};

/** Permission groups shown on the role form. */
export const PERMISSION_GROUPS: { label: string; permissions: Permission[] }[] = [
  { label: "Jobs", permissions: ["job.view_all", "job.create", "job.edit", "job.publish", "job.close", "job.export"] },
  { label: "Applications", permissions: ["application.view", "application.update_status", "application.assign", "application.note", "application.export"] },
  { label: "Case files & documents", permissions: ["case_file.view", "case_file.export", "document.view"] },
  { label: "Sources", permissions: ["client.view", "client.manage"] },
  { label: "Search", permissions: ["search.global"] },
  { label: "Audit Logs", permissions: ["audit_log.view_all", "audit_log.view_own", "audit_log.export"] },
  { label: "Administration", permissions: ["user.manage", "role.manage", "role.delete"] },
];

export const SYSTEM_ROLE_KEYS = {
  SUPER_ADMIN: "SUPER_ADMIN",
  ADMIN: "ADMIN",
  RECRUITER: "RECRUITER",
} as const;

export type SystemRoleKey = keyof typeof SYSTEM_ROLE_KEYS;

const P = PERMISSIONS;

/** Held by Super Admins only unless granted to another role. */
const SUPER_ADMIN_ONLY: Permission[] = [P.USER_MANAGE, P.ROLE_MANAGE, P.ROLE_DELETE, P.AUDIT_LOG_VIEW_ALL, P.AUDIT_LOG_VIEW_OWN, P.AUDIT_LOG_EXPORT, P.JOB_EXPORT, P.CASE_FILE_EXPORT, P.APPLICATION_EXPORT];

export const SYSTEM_ROLES: Record<SystemRoleKey, { name: string; description: string; permissions: Permission[] }> = {
  SUPER_ADMIN: {
    name: "Super Admin",
    description: "Complete access, including staff users and roles.",
    permissions: ALL_PERMISSIONS,
  },
  ADMIN: {
    name: "Admin",
    description: "Manages jobs, applications and case files.",
    permissions: ALL_PERMISSIONS.filter((p) => !SUPER_ADMIN_ONLY.includes(p)),
  },
  RECRUITER: {
    name: "Recruiter",
    description: "Works on their jobs: reviews applications and case files.",
    permissions: [
      P.APPLICATION_VIEW, P.APPLICATION_UPDATE_STATUS, P.APPLICATION_ASSIGN, P.APPLICATION_NOTE,
      P.CASE_FILE_VIEW, P.DOCUMENT_VIEW, P.CLIENT_VIEW, P.SEARCH_GLOBAL,
    ],
  },
};

/** Roles with these keys cannot be edited or deleted from the UI. */
export const LOCKED_ROLE_KEYS: string[] = [SYSTEM_ROLE_KEYS.SUPER_ADMIN];

export function resolvePermissions(rolePermissionCodes: string[][]): Set<Permission> {
  const known = new Set<string>(ALL_PERMISSIONS);
  return new Set(rolePermissionCodes.flat().filter((code): code is Permission => known.has(code)));
}
