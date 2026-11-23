// Before / after comparison for audit entries. Pure module.

import { cutText } from "@/lib/utils";
import type { AuditChange } from "@/modules/audit/catalog";

const MAX_VALUE = 300;

function text(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) return value.length ? clip(value.join(", ")) : null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return clip(String(value));
}

function clip(value: string): string {
  return value.length > MAX_VALUE ? `${cutText(value, MAX_VALUE - 1)}…` : value;
}

/**
 * Fields that differ between two views of a record (same keys, human-readable labels).
 * `namesOnly` fields are reported as changed without their values: long text, and personal
 * details that must not be kept forever in a log that can't be edited.
 */
export function auditChanges(before: Record<string, unknown>, after: Record<string, unknown>, namesOnly: readonly string[] | "all" = []): AuditChange[] {
  const raw = (v: unknown) => JSON.stringify(Array.isArray(v) ? (v.length ? v : null) : v === undefined || v === "" ? null : v);
  return Object.keys(after)
    .filter((field) => raw(before[field]) !== raw(after[field]))
    .map((field) => (namesOnly === "all" || namesOnly.includes(field) ? { field } : { field, before: text(before[field]), after: text(after[field]) }));
}

/** "Title, City and 2 more" */
export function changedFields(changes: AuditChange[]): string {
  const names = changes.map((c) => c.field.toLowerCase());
  if (names.length <= 3) return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
