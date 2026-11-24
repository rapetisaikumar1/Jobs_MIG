// Global search: sections, filters and their URL form. Pure module, safe to import anywhere.

import {
  APPLICATION_STATUS_LABELS,
  COUNTRY_LABELS,
  DOCUMENT_TYPE_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  JOB_STATUS_LABELS,
  QUALIFICATION_LABELS,
  WORK_ARRANGEMENT_LABELS,
  WORK_AUTH_STATUS_LABELS,
} from "@/config/options";
import { CA_PROVINCES, US_STATES } from "@/config/locations";
import { cleanList, parseDateInput } from "@/lib/format";
import { param, type SearchParams } from "@/lib/pagination";
import { cutText } from "@/lib/utils";
import { uuid } from "@/lib/validation";
import { PERMISSIONS as P, type Permission } from "@/modules/access-control/permissions";
import { listText, SEARCH_PATH } from "@/modules/search/path";

export { listText, SEARCH_PATH };
export const MAX_QUERY_LENGTH = 100;

// ----- Sections -----

export const SEARCH_MODULES = ["jobs", "candidates", "applications", "case-files", "documents", "sources", "users", "roles"] as const;
export type SearchModule = (typeof SEARCH_MODULES)[number];

export const MODULE_LABELS: Record<SearchModule, string> = {
  jobs: "Jobs",
  candidates: "Candidates",
  applications: "Applications",
  "case-files": "Case files",
  documents: "Documents",
  sources: "Sources",
  users: "Users",
  roles: "Roles",
};

/** Every permission a section needs: the same ones its admin pages check. Jobs need none (they are scoped). */
const MODULE_PERMISSIONS: Record<SearchModule, Permission[]> = {
  jobs: [],
  // Candidates have no page of their own; staff see them through the applications they can open.
  candidates: [P.APPLICATION_VIEW],
  applications: [P.APPLICATION_VIEW],
  "case-files": [P.CASE_FILE_VIEW],
  documents: [P.DOCUMENT_VIEW, P.APPLICATION_VIEW],
  sources: [P.CLIENT_VIEW],
  users: [P.USER_MANAGE],
  roles: [P.ROLE_MANAGE],
};

type Can = (permission: Permission) => boolean;

/** Sections this user may search. Empty without the global search permission. */
export function permittedModules(can: Can): SearchModule[] {
  if (!can(P.SEARCH_GLOBAL)) return [];
  return SEARCH_MODULES.filter((m) => MODULE_PERMISSIONS[m].every(can));
}

// ----- Filters -----

const JOB_LINKED: SearchModule[] = ["jobs", "case-files", "applications", "candidates", "documents"];
const CANDIDATE_LINKED: SearchModule[] = ["candidates", "applications", "documents"];

export type FilterGroup = "common" | "jobs" | "applications" | "candidates" | "documents" | "sources" | "users" | "roles";

export const FILTER_GROUP_LABELS: Record<FilterGroup, string> = {
  common: "General",
  jobs: "Jobs",
  applications: "Applications",
  candidates: "Candidates",
  documents: "Documents",
  sources: "Sources",
  users: "Users",
  roles: "Roles",
};

export const ACTIVE_LABELS = { active: "Active", inactive: "Inactive" } as const;
export const ROLE_TYPE_LABELS = { system: "Built-in", custom: "Custom" } as const;

const REGION_LABELS: Record<string, string> = Object.fromEntries([...US_STATES, ...CA_PROVINCES].map((r) => [r.code, r.name]));

type FilterDef = {
  label: string;
  group: FilterGroup;
  /** Sections that have this information. An active filter hides every other section. */
  modules: readonly SearchModule[];
  /** Extra permission, beyond the section's, needed to filter on this information. */
  permission?: Permission;
  /** Cleaned value, or undefined when it isn't valid (then the filter is ignored). */
  parse: (value: string) => string | undefined;
  /** Text for a value, for choices known in advance. */
  options?: Record<string, string>;
};

const oneOf = (options: Record<string, string>) => ({ options, parse: (v: string) => (Object.hasOwn(options, v) ? v : undefined) });
/** Real calendar dates in a range the database and time-zone arithmetic handle (half-typed years reach here). */
const date = { parse: (v: string) => (parseDateInput(v)?.toISOString().slice(0, 10) === v && v >= "1900-01-01" && v < "9999-01-01" ? v : undefined) };
const text = (max: number) => ({ parse: (v: string) => cutText(v, max) || undefined });
const number = (max: number, integer = false) => ({
  parse: (v: string) => {
    const n = Number(v);
    return /^\d+(\.\d+)?$/.test(v) && n <= max && (!integer || Number.isInteger(n)) ? String(n) : undefined;
  },
});
const id = { parse: (v: string) => (uuid.safeParse(v).success ? v.toLowerCase() : undefined) };

const define = <T extends Record<string, FilterDef>>(defs: T) => defs as { [K in keyof T]: FilterDef };

export const FILTERS = define({
  from: { label: "Date from", group: "common", modules: ["jobs", "candidates", "applications", "case-files", "documents", "users"], ...date },
  to: { label: "Date to", group: "common", modules: ["jobs", "candidates", "applications", "case-files", "documents", "users"], ...date },
  country: { label: "Country", group: "common", modules: JOB_LINKED, ...oneOf(COUNTRY_LABELS) },
  state: { label: "State / province", group: "common", modules: JOB_LINKED, ...oneOf(REGION_LABELS) },
  city: { label: "City", group: "common", modules: JOB_LINKED, ...text(100) },
  skills: {
    label: "Skills",
    group: "common",
    modules: JOB_LINKED,
    parse: (v) => cleanList(v.split(",").map((s) => cutText(s, 60))).slice(0, 10).join(",") || undefined,
  },

  jobStatus: { label: "Job status", group: "jobs", modules: JOB_LINKED, ...oneOf(JOB_STATUS_LABELS) },
  job: { label: "Job ID", group: "jobs", modules: JOB_LINKED, parse: (v) => cutText(v, 30).toUpperCase() || undefined },
  source: {
    label: "Source",
    group: "jobs",
    modules: JOB_LINKED,
    permission: P.CLIENT_VIEW,
    options: { none: "No source" },
    parse: (v) => (v === "none" ? v : id.parse(v)),
  },
  endClient: { label: "End Client", group: "jobs", modules: JOB_LINKED, permission: P.CLIENT_VIEW, ...text(150) },
  arrangement: { label: "Work arrangement", group: "jobs", modules: JOB_LINKED, ...oneOf(WORK_ARRANGEMENT_LABELS) },
  employment: { label: "Employment type", group: "jobs", modules: JOB_LINKED, ...oneOf(EMPLOYMENT_TYPE_LABELS) },
  experience: { label: "Years required", group: "jobs", modules: JOB_LINKED, ...number(60, true) },
  deadlineFrom: { label: "Deadline from", group: "jobs", modules: JOB_LINKED, ...date },
  deadlineTo: { label: "Deadline to", group: "jobs", modules: JOB_LINKED, ...date },
  createdBy: { label: "Job created by", group: "jobs", modules: JOB_LINKED, permission: P.JOB_VIEW_ALL, ...id },

  appStatus: { label: "Application status", group: "applications", modules: CANDIDATE_LINKED, ...oneOf(APPLICATION_STATUS_LABELS) },

  expMin: { label: "Experience from", group: "candidates", modules: CANDIDATE_LINKED, ...number(60) },
  expMax: { label: "Experience to", group: "candidates", modules: CANDIDATE_LINKED, ...number(60) },
  qualification: { label: "Qualification", group: "candidates", modules: CANDIDATE_LINKED, ...oneOf(QUALIFICATION_LABELS) },
  workAuth: { label: "Work authorization", group: "candidates", modules: CANDIDATE_LINKED, ...oneOf(WORK_AUTH_STATUS_LABELS) },
  notice: { label: "Notice period (max days)", group: "candidates", modules: CANDIDATE_LINKED, ...number(365, true) },
  prefArrangement: { label: "Preferred arrangement", group: "candidates", modules: CANDIDATE_LINKED, ...oneOf(WORK_ARRANGEMENT_LABELS) },
  prefEmployment: { label: "Preferred employment", group: "candidates", modules: CANDIDATE_LINKED, ...oneOf(EMPLOYMENT_TYPE_LABELS) },

  docType: { label: "Document type", group: "documents", modules: ["documents"], ...oneOf(DOCUMENT_TYPE_LABELS) },
  sourceStatus: { label: "Source status", group: "sources", modules: ["sources"], ...oneOf(ACTIVE_LABELS) },
  userStatus: { label: "User status", group: "users", modules: ["users"], ...oneOf({ active: "Active", inactive: "Deactivated" }) },
  role: { label: "Role", group: "users", modules: ["users"], ...id },
  roleType: { label: "Role type", group: "roles", modules: ["roles"], ...oneOf(ROLE_TYPE_LABELS) },
});

export type FilterKey = keyof typeof FILTERS;
export const FILTER_KEYS = Object.keys(FILTERS) as FilterKey[];
export type SearchFilters = Partial<Record<FilterKey, string>>;

/** Filters this user may use: those for at least one section they can search. */
export function permittedFilters(can: Can): FilterKey[] {
  const modules = permittedModules(can);
  return FILTER_KEYS.filter((key) => {
    const def = FILTERS[key];
    return (!def.permission || can(def.permission)) && def.modules.some((m) => modules.includes(m));
  });
}

/** Sections that have the information every active filter asks about, out of those given. */
export function modulesForFilters(filters: SearchFilters, modules: readonly SearchModule[]): SearchModule[] {
  const active = FILTER_KEYS.filter((k) => filters[k] !== undefined);
  return modules.filter((m) => active.every((k) => FILTERS[k].modules.includes(m)));
}

export type SearchRequest = {
  q: string;
  filters: SearchFilters;
  /** The one section to show in full, or undefined for all of them. */
  type?: SearchModule;
};

export function cleanQuery(value: string | undefined): string {
  const cleaned = (value ?? "").replace(/\s+/g, " ").trim();
  return cutText(cleaned, MAX_QUERY_LENGTH).trim();
}

/**
 * Reads a search from the URL. Anything invalid, or that the user has no permission for, is
 * dropped here, so a hand-written URL can never filter on information the user can't see.
 */
export function parseSearchRequest(params: SearchParams, can: Can): SearchRequest {
  const filters: SearchFilters = {};
  for (const key of permittedFilters(can)) {
    const raw = param(params, key);
    const value = raw === undefined ? undefined : FILTERS[key].parse(raw);
    if (value !== undefined) filters[key] = value;
  }
  const requested = param(params, "type") as SearchModule | undefined;
  const type = requested && modulesForFilters(filters, permittedModules(can)).includes(requested) ? requested : undefined;
  return { q: cleanQuery(param(params, "q")), filters, type };
}

/** Link to a search; `undefined` values in `change` remove that part. */
export function searchHref(request: SearchRequest, change: { q?: string; type?: SearchModule | null; filters?: SearchFilters } = {}): string {
  const usp = new URLSearchParams();
  const q = change.q ?? request.q;
  const type = change.type === null ? undefined : (change.type ?? request.type);
  const filters = change.filters ?? request.filters;
  if (q) usp.set("q", q);
  if (type) usp.set("type", type);
  for (const key of FILTER_KEYS) if (filters[key] !== undefined) usp.set(key, filters[key]);
  const qs = usp.toString();
  return qs ? `${SEARCH_PATH}?${qs}` : SEARCH_PATH;
}

export function hasFilters(filters: SearchFilters): boolean {
  return FILTER_KEYS.some((k) => filters[k] !== undefined);
}

/** One thing found. Plain data: sent as is to the browser by the search API. */
export type SearchHit = {
  id: string;
  href: string;
  title: string;
  details: string[];
  badge?: { label: string; tone: "neutral" | "info" | "progress" | "success" | "danger" | "muted" };
  /** ISO timestamp shown on the results page. */
  date?: string;
};

export type SearchGroup = { module: SearchModule; total: number; hits: SearchHit[] };
export type QuickSearchResponse = { groups: { module: SearchModule; label: string; hits: SearchHit[]; more: boolean }[] };
