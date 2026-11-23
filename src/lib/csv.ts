// CSV cells. Pure module.

/** Quoted, and neutralized where a spreadsheet would read it as a formula. */
export function csvCell(value: string | null | undefined): string {
  // Also after a separator inside the text: spreadsheets in some locales split cells at ";".
  let text = (value ?? "").replace(/([;\t\r\n][\s"]*)([=+\-@＝＋－＠])/g, "$1'$2");
  if (/^\s*[=+\-@＝＋－＠\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Makes Excel read the file as UTF-8. */
export const CSV_BOM = "﻿";
