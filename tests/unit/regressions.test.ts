/** Regression tests for defects found in end-to-end testing (pure code). */
import { describe, expect, it } from "vitest";
import { password } from "@/lib/validation";
import { likeText } from "@/lib/utils";
import { candidateSelfProfileSchema } from "@/modules/candidates/schemas";
import { displayFileName } from "@/modules/documents/file-rules";
import { parsePublicJobFilters } from "@/modules/jobs/public-filters";

describe("regressions", () => {
  it("long file names keep their extension", () => {
    expect(displayFileName(`${"L".repeat(250)}.pdf`)).toBe(`${"L".repeat(196)}.pdf`);
    expect(displayFileName("C:\\x\\Résumé (1).pdf")).toBe("Résumé (1).pdf");
    expect(displayFileName(`${"🚀".repeat(150)}.docx`)).toMatch(/\.docx$/);
    expect(encodeURIComponent(displayFileName(`a${"🚀".repeat(150)}.docx`))).toBeTruthy(); // never half an emoji
    expect(displayFileName("")).toBe("file");
  });
  it("passwords longer than the sign-in service accepts are refused up front", () => {
    expect(password.safeParse(`${"é".repeat(40)}a1`).success).toBe(false);
    expect(password.safeParse(`${"a".repeat(71)}1`).success).toBe(true);
    expect(password.safeParse("Motdepassé1").success).toBe(true);
  });
  it("all preferred employment types can be chosen", () => {
    const result = candidateSelfProfileSchema.shape.preferredEmploymentTypes.safeParse(["FULL_TIME", "CONTRACT", "PART_TIME", "FULL_TIME_CONTRACT"]);
    expect(result.success).toBe(true);
  });
  it("job search ignores made-up filter values and never cuts an emoji in half", () => {
    for (const v of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
      expect(parsePublicJobFilters({ workArrangement: v, employmentType: v })).toMatchObject({ workArrangement: undefined, employmentType: undefined });
    }
    const { q, location } = parsePublicJobFilters({ q: `${"x".repeat(99)}🚀`, location: `${"y".repeat(99)}🚀` });
    expect([encodeURIComponent(q!), encodeURIComponent(location!)]).toEqual(["x".repeat(99), "y".repeat(99)]);
  });
  it("escapes wildcards", () => expect(likeText("50%_a\\b")).toBe("50\\%\\_a\\\\b"));
});
