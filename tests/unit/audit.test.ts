import { describe, expect, it } from "vitest";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { csvCell } from "@/lib/csv";
import { auditCsv } from "@/modules/audit/csv";

describe("audit changes", () => {
  it("lists only what changed, readably", () => {
    expect(auditChanges({ A: 1, B: null, C: ["x"], D: false, E: "same" }, { A: 2, B: "", C: ["x", "y"], D: true, E: "same" })).toEqual([
      { field: "A", before: "1", after: "2" }, { field: "C", before: "x", after: "x, y" }, { field: "D", before: "No", after: "Yes" },
    ]);
  });
  it("leaves out values it must not keep, and shortens long ones", () => {
    expect(auditChanges({ Notes: "a" }, { Notes: "b" }, ["Notes"])).toEqual([{ field: "Notes" }]);
    expect(auditChanges({ X: 1 }, { X: 2 }, "all")).toEqual([{ field: "X" }]);
    expect(auditChanges({ X: "" }, { X: "z".repeat(1000) })[0].after).toHaveLength(300);
  });
  it("names the changed fields", () => {
    const of = (...f: string[]) => changedFields(f.map((field) => ({ field })));
    expect(of("Title")).toBe("title");
    expect(of("Title", "City")).toBe("title and city");
    expect(of("A", "B", "C", "D")).toBe("a, b and 2 more");
  });
});

describe("audit CSV", () => {
  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", " =1", "\r=1", "\uFF1D1"])("neutralizes the formula %j", (v) => expect(csvCell(v)).toMatch(/^"'/));
  it("neutralizes formulas after separators inside the text", () => {
    expect(csvCell('a;=HYPERLINK("x")')).toBe(`"a;'=HYPERLINK(""x"")"`);
    expect(csvCell('a;"=1+1;')).toBe(`"a;""'=1+1;"`);
  });
  it("quotes and escapes", () => {
    expect(csvCell('a "b", c\nd')).toBe('"a ""b"", c\nd"');
    expect(csvCell(null)).toBe('""');
  });
  it("uses labels and includes changes", () => {
    const csv = auditCsv([{ createdAt: new Date(0), actorName: "Ann", actorEmail: null, actorRoles: ["Admin"], module: "jobs", action: "STATUS_CHANGE", status: "FAILED", recordRef: "MIG-JOB-000001", recordName: null, description: "d", reason: "r", changes: [{ field: "Status", before: "Draft", after: "Open" }, { field: "Notes" }] }], () => "now");
    expect(csv.split("\r\n")[1]).toBe('"now","Ann","","Admin","Jobs","Status change","MIG-JOB-000001","","d","Failed","r","Status: Draft → Open; Notes: changed"');
  });
});
