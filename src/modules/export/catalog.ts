// Exports of the Jobs, Case Files and Applications lists: what exists and who may use it.
// Pure module, safe to import anywhere.

import { PERMISSIONS as P, type Permission } from "@/modules/access-control/permissions";

export const EXPORT_MODULES = ["jobs", "case-files", "applications"] as const;
export type ExportModule = (typeof EXPORT_MODULES)[number];

export const EXPORT_FORMATS = { xlsx: "Excel", csv: "CSV" } as const;
export type ExportFormat = keyof typeof EXPORT_FORMATS;

export const EXPORT_SCOPES = { all: "all records", filtered: "filtered results" } as const;
export type ExportScope = keyof typeof EXPORT_SCOPES;

type Definition = {
  one: string;
  many: string;
  fileName: string;
  /** Every permission needed: the export's own, and the one its list page checks. */
  permissions: Permission[];
  /** Names of the list's filters in its URL. */
  filters: readonly string[];
};

export const EXPORTS: Record<ExportModule, Definition> = {
  jobs: { one: "job", many: "jobs", fileName: "Jobs_Export", permissions: [P.JOB_EXPORT], filters: ["q", "status", "client"] },
  "case-files": { one: "case file", many: "case files", fileName: "Case_Files_Export", permissions: [P.CASE_FILE_EXPORT, P.CASE_FILE_VIEW], filters: ["q", "client"] },
  applications: { one: "application", many: "applications", fileName: "Applications_Export", permissions: [P.APPLICATION_EXPORT, P.APPLICATION_VIEW], filters: ["q", "job", "client", "status"] },
};

export const isExportModule = (value: string): value is ExportModule => (EXPORT_MODULES as readonly string[]).includes(value);

export function canExport(module: ExportModule, can: (permission: Permission) => boolean): boolean {
  return EXPORTS[module].permissions.every(can);
}

export function hasFilters(module: ExportModule, filters: object): boolean {
  return EXPORTS[module].filters.some((key) => !!(filters as Record<string, unknown>)[key]);
}

export function countOf(module: ExportModule, n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? EXPORTS[module].one : EXPORTS[module].many}`;
}
