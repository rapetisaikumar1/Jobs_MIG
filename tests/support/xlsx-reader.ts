import { crc32, inflateRawSync } from "node:zlib";

/** Reads a small .xlsx through its ZIP directory (checking sizes and checksums), for tests. */
export function readZip(file: Buffer): Map<string, string> {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  const parts = new Map<string, string>();
  let at = file.readUInt32LE(end + 16);
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    const [crc, packed, size, nameLength] = [file.readUInt32LE(at + 16), file.readUInt32LE(at + 20), file.readUInt32LE(at + 24), file.readUInt16LE(at + 28)];
    const local = file.readUInt32LE(at + 42);
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
    const data = inflateRawSync(file.subarray(start, start + packed));
    if (data.length !== size || (crc32(data) >>> 0) !== crc) throw new Error("corrupt part");
    parts.set(file.subarray(at + 46, at + 46 + nameLength).toString(), data.toString());
    at += 46 + nameLength;
  }
  return parts;
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/_x005F_/g, "_");

/** Rows as objects keyed by header. Numbers (and date serials) are numbers. */
export function readXlsx(chunks: Uint8Array[]): Record<string, string | number>[] {
  const xml = readZip(Buffer.concat(chunks)).get("xl/worksheets/sheet1.xml")!;
  const rows = [...xml.matchAll(/<row r="\d+">(.*?)<\/row>/gs)].map((row) =>
    Object.fromEntries([...row[1].matchAll(/<c r="([A-Z]+)\d+"[^>]*>(?:<is><t[^>]*>(.*?)<\/t><\/is>|<v>(.*?)<\/v>)<\/c>/gs)].map((c) => [c[1], c[3] === undefined ? unescape(c[2]) : Number(c[3])])),
  );
  const headers = rows[0] as Record<string, string>;
  return rows.slice(1).map((r) => Object.fromEntries(Object.entries(r).map(([col, v]) => [headers[col], v])));
}

export function readCsv(chunks: Uint8Array[]): Record<string, string>[] {
  const text = Buffer.concat(chunks).toString().replace(/^﻿/, "");
  const rows: string[][] = [[]];
  for (const m of text.matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|$)/g)) {
    if (m.index === text.length) break;
    rows[rows.length - 1].push(m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]);
    if (m[3] === "\r\n") rows.push([]);
  }
  if (!rows[rows.length - 1].length) rows.pop();
  return rows.slice(1).map((r) => Object.fromEntries(r.map((v, i) => [rows[0][i], v])));
}
