import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ForbiddenError } from "@/lib/action-result";
import { cutText, likeText } from "@/lib/utils";
import { fullName, parseDateInput, zonedDayStart } from "@/lib/format";
import { param, type SearchParams } from "@/lib/pagination";
import { cached } from "@/lib/ttl-cache";
import { uuid } from "@/lib/validation";
import type { StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS as P } from "@/modules/access-control/permissions";
import { AUDIT_ACTIONS, AUDIT_MODULES, AUDIT_STATUSES, auditRecordHref, type AuditChange } from "@/modules/audit/catalog";
import { recordLabels } from "@/modules/audit/record";

/** Counting stops here: exact totals of a huge history are slow and not useful. Sorting or a filter reaches the rest. */
export const AUDIT_COUNT_LIMIT = 10_000;
export const AUDIT_EXPORT_LIMIT = 10_000;

/** Entries the user may see. Every read of the audit logs goes through this. */
export function auditScopeWhere(ctx: StaffContext): Prisma.AuditLogWhereInput {
  if (ctx.can(P.AUDIT_LOG_VIEW_ALL)) return {};
  if (ctx.can(P.AUDIT_LOG_VIEW_OWN)) return { actorId: ctx.user.id };
  throw new ForbiddenError("You do not have access to the audit logs.");
}

export type AuditFilters = {
  q?: string;
  from?: string;
  to?: string;
  user?: string;
  role?: string;
  module?: string;
  action?: string;
  status?: string;
  oldestFirst: boolean;
};

const date = (v: string | undefined) => (v && parseDateInput(v)?.toISOString().slice(0, 10) === v && v >= "1900-01-01" && v < "9999-01-01" ? v : undefined);
const key = (map: object, v: string | undefined) => (v && Object.hasOwn(map, v) ? v : undefined);
const cut = (v: string | undefined, max: number) => (v && cutText(v, max).trim()) || undefined;

/** Reads filters from the URL; anything invalid is ignored. The user and role filters need "view all". */
export function parseAuditFilters(params: SearchParams, ctx: StaffContext): AuditFilters {
  const all = ctx.can(P.AUDIT_LOG_VIEW_ALL);
  const user = param(params, "user");
  return {
    q: cut(param(params, "q"), 100),
    from: date(param(params, "from")),
    to: date(param(params, "to")),
    user: all && user && uuid.safeParse(user).success ? user : undefined,
    role: all ? cut(param(params, "role"), 100) : undefined,
    module: key(AUDIT_MODULES, param(params, "module")),
    action: key(AUDIT_ACTIONS, param(params, "action")),
    status: key(AUDIT_STATUSES, param(params, "status")),
    oldestFirst: param(params, "sort") === "oldest",
  };
}

export function hasAuditFilters(f: AuditFilters): boolean {
  return Object.entries(f).some(([k, v]) => k !== "oldestFirst" && v !== undefined);
}

function auditWhere(ctx: StaffContext, f: AuditFilters, timeZone: string): Prisma.AuditLogWhereInput {
  const words = (f.q ?? "").split(/\s+/).filter(Boolean).slice(0, 6);
  return {
    AND: [
      auditScopeWhere(ctx),
      ...words.map((w) => ({ searchText: { contains: likeText(w), mode: "insensitive" as const } })),
      f.from ? { createdAt: { gte: zonedDayStart(f.from, timeZone) } } : {},
      f.to ? { createdAt: { lt: zonedDayStart(f.to, timeZone, 1) } } : {},
      f.user ? { actorId: f.user } : {},
      f.role ? { actorRoles: { has: f.role } } : {},
      f.module ? { module: f.module } : {},
      f.action ? { action: f.action } : {},
      f.status ? { status: f.status } : {},
    ],
  };
}

export type AuditRow = {
  id: string;
  createdAt: Date;
  actorName: string;
  actorEmail: string | null;
  actorRoles: string[];
  module: string;
  action: string;
  status: string;
  recordRef: string | null;
  recordName: string | null;
  description: string;
  reason: string | null;
  changes: AuditChange[];
  href: string | null;
};

async function load(ctx: StaffContext, where: Prisma.AuditLogWhereInput, f: AuditFilters, page: { skip: number; take: number }): Promise<AuditRow[]> {
  const direction = f.oldestFirst ? ("asc" as const) : ("desc" as const);
  const rows = await prisma.auditLog.findMany({ where, orderBy: [{ createdAt: direction }, { id: direction }], ...page, omit: { searchText: true } });

  // Entries about records the user couldn't see are stored without the record's name. Only people who
  // may see everyone's activity get it filled in.
  const names = new Map<string, { ref: string | null; name: string | null }>();
  if (ctx.can(P.AUDIT_LOG_VIEW_ALL)) {
    const missing = rows.filter((r) => r.entityId && !r.recordRef && !r.recordName);
    for (const auditModule of new Set(missing.map((r) => r.module))) {
      const ids = [...new Set(missing.filter((r) => r.module === auditModule).map((r) => r.entityId!))];
      for (const [id, label] of await recordLabels(auditModule, ids)) names.set(`${auditModule}:${id}`, label);
    }
  }
  return rows.map(({ entityId, actorId, changes, ...r }) => {
    void actorId;
    const label = names.get(`${r.module}:${entityId}`);
    const record = { recordRef: r.recordRef ?? label?.ref ?? null, recordName: r.recordName ?? label?.name ?? null };
    return { ...r, ...record, changes: (changes as AuditChange[] | null) ?? [], href: auditRecordHref({ ...r, ...record, entityId }, ctx.can) };
  });
}

export async function listAuditLogs(ctx: StaffContext, filters: AuditFilters, options: { page: number; pageSize: number; timeZone: string }) {
  const where = auditWhere(ctx, filters, options.timeZone);
  const [counted, rows] = await Promise.all([
    prisma.auditLog.count({ where, take: AUDIT_COUNT_LIMIT + 1 }),
    load(ctx, where, filters, { skip: (options.page - 1) * options.pageSize, take: options.pageSize }),
  ]);
  return { total: Math.min(counted, AUDIT_COUNT_LIMIT), more: counted > AUDIT_COUNT_LIMIT, rows };
}

export async function exportAuditLogs(ctx: StaffContext, filters: AuditFilters, timeZone: string): Promise<AuditRow[]> {
  if (!ctx.can(P.AUDIT_LOG_EXPORT)) throw new ForbiddenError("You do not have access to export audit logs.");
  return load(ctx, auditWhere(ctx, filters, timeZone), filters, { skip: 0, take: AUDIT_EXPORT_LIMIT });
}

/** Users and roles to filter by; only for people who may see everyone's activity. */
export async function auditFilterOptions(ctx: StaffContext): Promise<{ users: { id: string; name: string }[]; roles: string[] }> {
  if (!ctx.can(P.AUDIT_LOG_VIEW_ALL)) return { users: [], roles: [] };
  const [users, roles, logged] = await Promise.all([
    prisma.user.findMany({ where: { type: "STAFF" }, select: { id: true, firstName: true, lastName: true, isActive: true }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] }),
    prisma.role.findMany({ select: { name: true } }),
    // Roles since renamed or deleted, and "Candidate".
    cached("audit:roles", 600_000, () => prisma.$queryRaw<{ name: string }[]>`SELECT DISTINCT unnest(actor_roles) AS name FROM audit_logs`),
  ]);
  return {
    users: users.map((u) => ({ id: u.id, name: u.isActive ? fullName(u) : `${fullName(u)} (deactivated)` })),
    roles: [...new Set([...roles, ...logged].map((r) => r.name))].sort((a, b) => a.localeCompare(b)),
  };
}
