// CSV for the audit log export. Pure module.

import { CSV_BOM, csvCell } from "@/lib/csv";
import { AUDIT_ACTIONS, AUDIT_MODULES, AUDIT_STATUSES, type AuditChange } from "@/modules/audit/catalog";

const label = (map: Record<string, string>, code: string) => (Object.hasOwn(map, code) ? map[code] : code);

type Row = {
  createdAt: Date; actorName: string; actorEmail: string | null; actorRoles: string[]; module: string; action: string; status: string;
  recordRef: string | null; recordName: string | null; description: string; reason: string | null; changes: AuditChange[];
};

export function changeText(c: AuditChange): string {
  if (c.before === undefined && c.after === undefined) return `${c.field}: changed`;
  return `${c.field}: ${c.before ?? "(empty)"} → ${c.after ?? "(empty)"}`;
}

export function auditCsv(rows: Row[], formatDateTime: (date: Date) => string): string {
  const header = ["Date and time", "User", "Email", "Role", "Module", "Action", "Record ID", "Record name", "Description", "Status", "Reason", "Changes"];
  const lines = rows.map((r) => [
    formatDateTime(r.createdAt), r.actorName, r.actorEmail, r.actorRoles.join(", "), label(AUDIT_MODULES, r.module), label(AUDIT_ACTIONS, r.action),
    r.recordRef, r.recordName, r.description, label(AUDIT_STATUSES, r.status), r.reason, r.changes.map(changeText).join("; "),
  ]);
  return `${CSV_BOM}${[header, ...lines].map((cells) => cells.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
