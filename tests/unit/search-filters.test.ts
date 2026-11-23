import { describe, expect, it } from "vitest";
import { zonedDayStart } from "@/lib/format";
import { PERMISSIONS as P, SYSTEM_ROLES, type Permission } from "@/modules/access-control/permissions";
import {
  cleanQuery, FILTER_KEYS, FILTERS, modulesForFilters, parseSearchRequest, permittedFilters, permittedModules, SEARCH_MODULES, searchHref,
} from "@/modules/search/filters";

const can = (...permissions: Permission[]) => (p: Permission) => permissions.includes(p);
const role = (key: keyof typeof SYSTEM_ROLES) => can(...SYSTEM_ROLES[key].permissions);
const superAdmin = role("SUPER_ADMIN");
const UUID = "0b0e9c51-3c1f-4b7e-9a53-0f8f0d3c9d11";

describe("searchable sections", () => {
  it("follow the permissions of the pages they link to", () => {
    expect(permittedModules(superAdmin)).toEqual([...SEARCH_MODULES]);
    expect(permittedModules(role("ADMIN"))).toEqual(["jobs", "candidates", "applications", "case-files", "documents", "sources"]);
    expect(permittedModules(role("RECRUITER"))).toEqual(["jobs", "candidates", "applications", "case-files", "documents", "sources"]);
    expect(permittedModules(can(P.SEARCH_GLOBAL))).toEqual(["jobs"]);
    expect(permittedModules(can(P.SEARCH_GLOBAL, P.CASE_FILE_VIEW))).toEqual(["jobs", "case-files"]);
    expect(permittedModules(can(P.SEARCH_GLOBAL, P.DOCUMENT_VIEW))).toEqual(["jobs"]); // documents also need application.view
    expect(permittedModules(can(P.SEARCH_GLOBAL, P.USER_MANAGE))).toEqual(["jobs", "users"]);
  });
  it("are all closed without the global search permission", () => {
    const everythingElse = SYSTEM_ROLES.SUPER_ADMIN.permissions.filter((p) => p !== P.SEARCH_GLOBAL);
    expect(permittedModules(can(...everythingElse))).toEqual([]);
    expect(permittedFilters(can(...everythingElse))).toEqual([]);
  });
});

describe("search filters", () => {
  it("every filter belongs to at least one section", () => {
    for (const key of FILTER_KEYS) expect(FILTERS[key].modules.length).toBeGreaterThan(0);
  });
  it("are offered only with the permission for what they filter on", () => {
    expect(permittedFilters(superAdmin)).toEqual(FILTER_KEYS);
    const jobsOnly = permittedFilters(can(P.SEARCH_GLOBAL));
    for (const hidden of ["source", "createdBy", "appStatus", "expMin", "qualification", "docType", "sourceStatus", "userStatus", "role", "roleType"] as const) {
      expect(jobsOnly).not.toContain(hidden);
    }
    expect(jobsOnly).toContain("jobStatus");
  });
  it("drop unauthorized values from a hand-written URL", () => {
    const params = { q: "x", source: UUID, createdBy: UUID, appStatus: "APPLIED", userStatus: "active", role: UUID, jobStatus: "DRAFT", type: "users" };
    expect(parseSearchRequest(params, can(P.SEARCH_GLOBAL))).toEqual({ q: "x", filters: { jobStatus: "DRAFT" }, type: undefined });
  });
  it.each([
    ["jobStatus", "NOPE"], ["jobStatus", "__proto__"], ["jobStatus", "constructor"], ["from", "2026-02-31x"], ["from", "2026-13-01"], ["from", "0020-01-01"], ["from", "2026-02-30"], ["to", "9999-12-31"], ["source", "'; drop table"],
    ["experience", "-1"], ["experience", "1.5"], ["experience", "1e3"], ["expMin", "abc"], ["expMax", "61"], ["notice", "Infinity"], ["country", "XX"], ["state", "ZZ"], ["role", "1"],
  ])("ignore invalid %s=%s", (key, value) => {
    expect(parseSearchRequest({ [key]: value }, superAdmin).filters).toEqual({});
  });
  it("normalize values", () => {
    expect(parseSearchRequest({ skills: " Java,  Spring   Boot ,java,", job: "mig-job-000001", expMin: "05", source: "none" }, superAdmin).filters).toEqual({
      skills: "Java,Spring Boot", job: "MIG-JOB-000001", expMin: "5", source: "none",
    });
    expect(cleanQuery("  a \n b\t ")).toBe("a b");
    expect(cleanQuery("x".repeat(500))).toHaveLength(100);
    expect(parseSearchRequest({ q: "a\u0000b" }, superAdmin).q).toBe("ab");
  });
  it("never leave half an emoji when cutting long text", () => {
    // encodeURIComponent throws on a lone surrogate.
    const whole = (v: string | undefined) => expect(encodeURIComponent(v!)).toBeTruthy();
    whole(cleanQuery("x".repeat(99) + "🚀🚀"));
    whole(cleanQuery("a\uD83D b\uDE80"));
    const { filters } = parseSearchRequest({ city: "x".repeat(99) + "🚀", skills: "y".repeat(59) + "🚀", job: "z".repeat(29) + "🚀" }, superAdmin);
    whole(filters.city); whole(filters.skills); whole(filters.job);
    expect(cleanQuery("ok 🚀")).toBe("ok 🚀");
  });
  it("limit the sections to those that have every filtered field", () => {
    const all = permittedModules(superAdmin);
    expect(modulesForFilters({}, all)).toEqual(all);
    expect(modulesForFilters({ jobStatus: "DRAFT" }, all)).toEqual(["jobs", "candidates", "applications", "case-files", "documents"]);
    expect(modulesForFilters({ jobStatus: "DRAFT", appStatus: "APPLIED" }, all)).toEqual(["candidates", "applications", "documents"]);
    expect(modulesForFilters({ docType: "RESUME", userStatus: "active" }, all)).toEqual([]);
  });
  it("ignore a section tab that the filters or permissions rule out", () => {
    expect(parseSearchRequest({ type: "users", jobStatus: "DRAFT" }, superAdmin).type).toBeUndefined();
    expect(parseSearchRequest({ type: "roles" }, role("ADMIN")).type).toBeUndefined();
    expect(parseSearchRequest({ type: "roles" }, superAdmin).type).toBe("roles");
    expect(parseSearchRequest({ type: "toString" }, superAdmin).type).toBeUndefined();
  });
  it("round-trip through the URL", () => {
    const request = parseSearchRequest({ q: "a&b=c", type: "jobs", jobStatus: "PUBLISHED", city: "São Paulo", skills: "C#,C++" }, superAdmin);
    const params = Object.fromEntries(new URL(searchHref(request), "http://x").searchParams);
    expect(parseSearchRequest(params, superAdmin)).toEqual(request);
    expect(searchHref(request, { type: null, filters: {} })).toBe("/admin/search?q=a%26b%3Dc");
  });
});

describe("zonedDayStart", () => {
  it.each([
    ["2026-01-15", "America/Toronto", 0, "2026-01-15T05:00:00.000Z"],
    ["2026-07-15", "America/Toronto", 0, "2026-07-15T04:00:00.000Z"],
    ["2026-07-15", "Asia/Kolkata", 0, "2026-07-14T18:30:00.000Z"],
    ["2026-07-15", "UTC", 1, "2026-07-16T00:00:00.000Z"],
    ["2026-03-08", "America/New_York", 0, "2026-03-08T05:00:00.000Z"], // clocks go forward at 2 am
    ["2026-03-08", "America/New_York", 1, "2026-03-09T04:00:00.000Z"],
    ["2026-11-01", "America/New_York", 1, "2026-11-02T05:00:00.000Z"], // clocks go back
    ["2026-04-05", "Pacific/Auckland", 1, "2026-04-05T12:00:00.000Z"],
  ])("%s in %s (+%i)", (date, tz, add, expected) => {
    expect(zonedDayStart(date, tz, add).toISOString()).toBe(expected);
  });
});
