import { describe, expect, it } from "vitest";
import { ALL_PERMISSIONS, PERMISSIONS as P, SYSTEM_ROLES, type Permission } from "@/modules/access-control/permissions";
import { canExport, countOf, hasFilters } from "@/modules/export/catalog";
import { csvWriter, xlsxWriter, xmlText, type Column } from "@/modules/export/spreadsheet";
import { readCsv, readXlsx, readZip } from "../support/xlsx-reader";

type Row = { t: string | null; n: number | null; d: Date | null };
const columns: Column<Row>[] = [
  { header: "Text", type: "text", width: 10, value: (r) => r.t },
  { header: "Number", type: "number", width: 10, value: (r) => r.n },
  { header: "Day", type: "date", width: 10, value: (r) => r.d },
  { header: "Time", type: "datetime", width: 10, value: (r) => r.d },
  { header: "Calendar", type: "calendar", width: 10, value: (r) => r.d },
];
const late = new Date("2026-11-24T02:30:00Z"); // still the 23rd in Toronto
const both = async (rows: Row[], tz = "America/Toronto") => {
  const [x, c] = [xlsxWriter("Sheet & Co", columns, tz), csvWriter(columns, tz)];
  for (const w of [x, c]) await w.write(rows);
  return { xlsx: await x.finish(), csv: await c.finish() };
};
const TRICKY = ['a "quoted", value', "line one\nline two", "<b>&amp;</b>", "日本語 Ñandú 🚀", "_x0041_", "  spaced  ", "O'Brien", "C++ / C#", ".NET"];

describe("spreadsheet writers", () => {
  it("write a valid workbook with typed cells", async () => {
    const { xlsx } = await both([{ t: "hello", n: 12.5, d: late }, { t: null, n: null, d: null }]);
    const zip = readZip(Buffer.concat(xlsx));
    expect([...zip.keys()].sort()).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"]);
    expect(zip.get("xl/workbook.xml")).toContain('name="Sheet &amp; Co"');
    const [row, empty] = readXlsx(xlsx);
    expect(row).toEqual({ Text: "hello", Number: 12.5, Day: 46349, Time: expect.closeTo(46349 + 21.5 / 24, 6), Calendar: 46350 });
    expect(empty).toEqual({});
  });
  it("write dates in the viewer's time zone, calendar dates unshifted", async () => {
    const { csv } = await both([{ t: "x", n: 1, d: late }]);
    expect(readCsv(csv)[0]).toEqual({ Text: "x", Number: "1", Day: "2026-11-23", Time: "2026-11-23 21:30", Calendar: "2026-11-24" });
    expect(readCsv((await both([{ t: "x", n: 1, d: late }], "Asia/Kolkata")).csv)[0]).toMatchObject({ Day: "2026-11-24", Time: "2026-11-24 08:00" });
  });
  it("keep special characters exactly", async () => {
    const { xlsx, csv } = await both(TRICKY.map((t) => ({ t, n: 0, d: null })));
    expect(readXlsx(xlsx).map((r) => r.Text)).toEqual(TRICKY);
    expect(readCsv(csv).map((r) => r.Text)).toEqual(TRICKY);
  });
  it("never let text run as a formula", async () => {
    const { xlsx, csv } = await both([{ t: '=HYPERLINK("http://evil")', n: -5, d: null }, { t: "a;=1+1", n: 0, d: null }]);
    expect(readCsv(csv).map((r) => r.Text)).toEqual([`'=HYPERLINK("http://evil")`, "a;'=1+1"]);
    expect(readCsv(csv)[0].Number).toBe("-5"); // real numbers are left alone
    expect(readZip(Buffer.concat(xlsx)).get("xl/worksheets/sheet1.xml")).not.toContain("<f>");
    expect(readXlsx(xlsx)[0].Text).toBe('=HYPERLINK("http://evil")');
  });
  it("drop what XML can't hold", () => {
    expect(xmlText("a\u0000b\uD83Dc￿")).toBe("abc");
    expect(xmlText("x".repeat(40_000))).toHaveLength(32_767);
  });
  it("write many batches", async () => {
    const w = xlsxWriter("S", columns, "UTC");
    for (let i = 0; i < 20; i++) await w.write(Array.from({ length: 500 }, (_, k) => ({ t: `row ${i * 500 + k}`, n: i, d: late })));
    const rows = readXlsx(await w.finish());
    expect(rows).toHaveLength(10_000);
    expect(new Set(rows.map((r) => r.Text)).size).toBe(10_000);
  });
});

describe("export permissions", () => {
  const can = (...held: Permission[]) => (p: Permission) => held.includes(p);
  it("need the export permission and the list's own", () => {
    expect(canExport("jobs", can(P.JOB_EXPORT))).toBe(true);
    expect(canExport("case-files", can(P.CASE_FILE_EXPORT))).toBe(false);
    expect(canExport("case-files", can(P.CASE_FILE_EXPORT, P.CASE_FILE_VIEW))).toBe(true);
    expect(canExport("applications", can(P.APPLICATION_EXPORT))).toBe(false);
    expect(canExport("applications", can(...ALL_PERMISSIONS.filter((p) => p !== P.APPLICATION_EXPORT)))).toBe(false);
  });
  it("are Super Admin only by default", () => {
    for (const p of [P.JOB_EXPORT, P.CASE_FILE_EXPORT, P.APPLICATION_EXPORT]) {
      expect(SYSTEM_ROLES.SUPER_ADMIN.permissions).toContain(p);
      expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain(p);
      expect(SYSTEM_ROLES.RECRUITER.permissions).not.toContain(p);
    }
  });
  it("helpers", () => {
    expect(countOf("case-files", 1)).toBe("1 case file");
    expect(countOf("jobs", 1234)).toBe("1,234 jobs");
    expect(hasFilters("jobs", { q: undefined, status: "DRAFT" })).toBe(true);
    expect(hasFilters("jobs", { q: undefined, job: "x" })).toBe(false);
  });
});
