import { createDeflateRaw, deflateRawSync } from "node:zlib";
import { CSV_BOM, csvCell } from "@/lib/csv";

// CSV and Excel files from typed columns. The Excel writer is deliberately small: one sheet, a
// bold frozen header, filters, real numbers and dates. Rows are written in batches and compressed
// as they arrive, so a large export doesn't hold the whole sheet in memory.

export type Column<Row> = {
  header: string;
  /** "date" / "datetime": an instant, shown in the viewer's time zone. "calendar": a date without a time zone. */
  type: "text" | "number" | "date" | "datetime" | "calendar";
  width: number;
  value: (row: Row) => string | number | Date | null | undefined;
};

export interface SheetWriter<Row> {
  write(rows: Row[]): Promise<void>;
  finish(): Promise<Uint8Array[]>;
}

// ----- Dates -----

type Parts = { year: number; month: number; day: number; hour: number; minute: number };

function wallClock(timeZone: string): (date: Date) => Parts {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  return (date) => Object.fromEntries(format.formatToParts(date).map((p) => [p.type, Number(p.value)])) as Parts;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A date cell as local parts: calendar dates are stored at UTC midnight and never shift. */
function dateParts<Row>(column: Column<Row>, date: Date, local: (date: Date) => Parts): Parts {
  if (column.type !== "calendar") return local(date);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: 0, minute: 0 };
}

// ----- CSV -----

export function csvWriter<Row>(columns: Column<Row>[], timeZone: string): SheetWriter<Row> {
  const local = wallClock(timeZone);
  const line = (cells: string[]) => `${cells.join(",")}\r\n`;
  const chunks: Uint8Array[] = [Buffer.from(CSV_BOM + line(columns.map((c) => csvCell(c.header))))];
  const cell = (column: Column<Row>, row: Row): string => {
    const value = column.value(row);
    if (value === null || value === undefined || value === "") return "";
    if (typeof value === "number") return String(value);
    if (value instanceof Date) {
      const p = dateParts(column, value, local);
      const day = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
      return column.type === "datetime" ? `${day} ${pad(p.hour)}:${pad(p.minute)}` : day;
    }
    return csvCell(String(value));
  };
  return {
    async write(rows) {
      chunks.push(Buffer.from(rows.map((row) => line(columns.map((c) => cell(c, row)))).join("")));
    },
    finish: async () => chunks,
  };
}

// ----- Excel -----

const MAX_CELL_TEXT = 32_767;

/** Text safe inside XML, and not read by Excel as an escape sequence ("_x0041_"). */
export function xmlText(value: string): string {
  return value
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .slice(0, MAX_CELL_TEXT)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const STYLE = { header: 1, date: 2, datetime: 3 } as const;
const STYLES = `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1F2F4"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

export function xlsxWriter<Row>(sheetName: string, columns: Column<Row>[], timeZone: string): SheetWriter<Row> {
  const local = wallClock(timeZone);
  const sheet = new ZipPart("xl/worksheets/sheet1.xml");
  const lastColumn = columnName(columns.length - 1);
  let rowNumber = 1;

  const textCell = (ref: string, text: string, style = 0) =>
    `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ""}><is><t xml:space="preserve">${xmlText(text)}</t></is></c>`;
  const cell = (column: Column<Row>, row: Row, ref: string): string => {
    const value = column.value(row);
    if (value === null || value === undefined || value === "") return "";
    if (typeof value === "number") return Number.isFinite(value) ? `<c r="${ref}"><v>${value}</v></c>` : "";
    if (value instanceof Date) {
      const p = dateParts(column, value, local);
      // Excel counts days from 1899-12-30.
      const serial = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) / 86_400_000 + 25_569;
      return column.type === "datetime" ? `<c r="${ref}" s="${STYLE.datetime}"><v>${serial}</v></c>` : `<c r="${ref}" s="${STYLE.date}"><v>${Math.floor(serial)}</v></c>`;
    }
    return textCell(ref, String(value));
  };

  const head =
    `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join("")}</cols><sheetData>` +
    `<row r="1">${columns.map((c, i) => textCell(`${columnName(i)}1`, c.header, STYLE.header)).join("")}</row>`;
  const names = columns.map((_, i) => columnName(i));

  return {
    async write(rows) {
      let xml = rowNumber === 1 ? head : "";
      for (const row of rows) {
        rowNumber += 1;
        xml += `<row r="${rowNumber}">${columns.map((c, i) => cell(c, row, `${names[i]}${rowNumber}`)).join("")}</row>`;
      }
      await sheet.write(xml);
    },
    async finish() {
      if (rowNumber === 1) await sheet.write(head);
      await sheet.write(`</sheetData><autoFilter ref="A1:${lastColumn}${rowNumber}"/></worksheet>`);
      const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
      const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
      const packaging = "http://schemas.openxmlformats.org/package/2006";
      const type = "application/vnd.openxmlformats-officedocument.spreadsheetml";
      const parts = [
        ZipPart.of("[Content_Types].xml", `${XML}<Types xmlns="${packaging}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`),
        ZipPart.of("_rels/.rels", `${XML}<Relationships xmlns="${packaging}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
        ZipPart.of("xl/workbook.xml", `${XML}<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="${xmlText(sheetName)}" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${xmlText(sheetName)}'!$A$1:$${lastColumn}$${rowNumber}</definedName></definedNames></workbook>`),
        ZipPart.of("xl/_rels/workbook.xml.rels", `${XML}<Relationships xmlns="${packaging}/relationships"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/></Relationships>`),
        ZipPart.of("xl/styles.xml", STYLES),
      ];
      await sheet.end();
      return zip([...parts, sheet]);
    },
  };
}

// ----- ZIP container -----

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

class ZipPart {
  readonly compressed: Buffer[] = [];
  size = 0;
  private crcState = 0xffffffff;
  private readonly deflate = createDeflateRaw();
  private failure: Error | null = null;

  constructor(readonly name: string) {
    this.deflate.on("data", (chunk: Buffer) => this.compressed.push(chunk));
    this.deflate.on("error", (error) => (this.failure = error));
  }

  static of(name: string, text: string): ZipPart {
    const part = new ZipPart(name);
    const bytes = Buffer.from(text);
    part.track(bytes);
    part.compressed.push(deflateRawSync(bytes));
    return part;
  }

  get crc() {
    return (this.crcState ^ 0xffffffff) >>> 0;
  }
  get compressedSize() {
    return this.compressed.reduce((sum, c) => sum + c.length, 0);
  }

  private track(bytes: Buffer) {
    let crc = this.crcState;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    this.crcState = crc;
    this.size += bytes.length;
  }

  async write(text: string): Promise<void> {
    const bytes = Buffer.from(text);
    this.track(bytes);
    if (this.failure) throw this.failure;
    if (!this.deflate.write(bytes)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.deflate.off("drain", done).off("error", done);
          resolve();
        };
        this.deflate.once("drain", done).once("error", done);
      });
    }
    if (this.failure) throw this.failure;
  }

  async end(): Promise<void> {
    if (this.failure) throw this.failure;
    await new Promise<void>((resolve, reject) => this.deflate.once("end", resolve).once("error", reject).end());
  }
}

function zip(parts: ZipPart[]): Uint8Array[] {
  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(0x0800, 2); // UTF-8 names
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0x21, 8); // 1980-01-01
    common.writeUInt32LE(part.crc, 10);
    common.writeUInt32LE(part.compressedSize, 14);
    common.writeUInt32LE(part.size, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, name]);

    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, name]));
    chunks.push(local, ...part.compressed);
    offset += local.length + part.compressedSize;
  }
  const directorySize = directory.reduce((sum, d) => sum + d.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return [...chunks, ...directory, end];
}
