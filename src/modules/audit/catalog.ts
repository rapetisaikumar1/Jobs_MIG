// Audit Logs: modules, action types and shared types. Pure module, safe to import anywhere.

import { PERMISSIONS as P, type Permission } from "@/modules/access-control/permissions";

export const AUDIT_LOGS_PATH = "/admin/audit-logs";

export const AUDIT_MODULES = {
  auth: "Authentication",
  jobs: "Jobs",
  "case-files": "Case files",
  applications: "Applications",
  candidates: "Candidates",
  sources: "Sources",
  users: "Users",
  roles: "Roles",
  "audit-logs": "Audit Logs",
} as const;
export type AuditModule = keyof typeof AUDIT_MODULES;

export const AUDIT_ACTIONS = {
  LOGIN: "Login",
  LOGOUT: "Logout",
  PASSWORD_CHANGE: "Password change",
  PASSWORD_RESET_REQUEST: "Password reset request",
  CREATE: "Create",
  UPDATE: "Update",
  DELETE: "Delete",
  STATUS_CHANGE: "Status change",
  ACTIVATE: "Activate",
  DEACTIVATE: "Deactivate",
  ASSIGN: "Assignment",
  NOTE: "Note",
  UPLOAD: "Upload",
  DOWNLOAD: "View / download",
  ROLE_ASSIGN: "Role assignment",
  PERMISSION_CHANGE: "Permission change",
  EXPORT: "Export",
} as const;
export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const AUDIT_STATUSES = { SUCCESS: "Success", FAILED: "Failed" } as const;
export type AuditStatus = keyof typeof AUDIT_STATUSES;

/** One changed field. A missing side means the value isn't kept (long text, personal details). */
export type AuditChange = { field: string; before?: string | null; after?: string | null };

type Can = (permission: Permission) => boolean;

export const canViewAuditLogs = (can: Can) => can(P.AUDIT_LOG_VIEW_ALL) || can(P.AUDIT_LOG_VIEW_OWN);
export const canExportAuditLogs = (can: Can) => can(P.AUDIT_LOG_EXPORT) && canViewAuditLogs(can);

/** Where an entry's record opens, if the viewer can open that section. */
export function auditRecordHref(entry: { module: string; action: string; entityId: string | null; recordRef: string | null }, can: Can): string | null {
  const { module, entityId: id, recordRef: ref } = entry;
  if (entry.action === "DELETE") return null;
  if (module === "jobs" && ref) return `/admin/jobs/${ref}`;
  if (module === "applications" && ref && can(P.APPLICATION_VIEW)) return `/admin/applications/${ref}`;
  if (module === "sources" && id && can(P.CLIENT_VIEW)) return `/admin/sources/${id}`;
  if (module === "users" && id && can(P.USER_MANAGE)) return `/admin/users/${id}`;
  if (module === "roles" && id && can(P.ROLE_MANAGE)) return `/admin/roles/${id}`;
  return null;
}
