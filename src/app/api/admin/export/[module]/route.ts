import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { AppError } from "@/lib/action-result";
import { calendarDateIn } from "@/lib/format";
import { allowRequest } from "@/lib/memory-rate-limit";
import type { SearchParams } from "@/lib/pagination";
import { prisma } from "@/lib/prisma";
import { getViewerTimeZone } from "@/lib/request";
import { getStaffContext } from "@/modules/access-control/context";
import { recordAudit, recordAuditSafely, staffActor } from "@/modules/audit/record";
import { canExport, countOf, EXPORT_FORMATS, EXPORTS, isExportModule, type ExportFormat, type ExportScope } from "@/modules/export/catalog";
import { buildExport } from "@/modules/export/service";

/** Large exports read many records before the download starts. */
export const maxDuration = 60;

const headers = { "Cache-Control": "no-store" };
const error = (message: string, status: number) => NextResponse.json({ error: message }, { status, headers });

const bodySchema = z.object({
  format: z.enum(["xlsx", "csv"]),
  scope: z.enum(["all", "filtered"]),
  /** The list's query string, e.g. "q=java&status=PUBLISHED". */
  filters: z.string().max(2000).default(""),
});

const CONTENT_TYPES: Record<ExportFormat, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv; charset=utf-8",
};
const FORMAT_NAMES: Record<ExportFormat, string> = { xlsx: `${EXPORT_FORMATS.xlsx} (.xlsx)`, csv: `${EXPORT_FORMATS.csv} (.csv)` };

const running = new Set<string>();

/** As the list page receives them (repeated keys as arrays). */
function searchParams(query: string): SearchParams {
  const usp = new URLSearchParams(query);
  return Object.fromEntries([...new Set(usp.keys())].map((key) => [key, usp.getAll(key)]));
}

/** Downloads a list (Jobs, Case Files, Applications) as Excel or CSV. POST: every export is recorded. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ module: string }> }) {
  const { module } = await params;
  if (!isExportModule(module)) return error("Not found", 404);
  const ctx = await getStaffContext();
  if (!ctx) return error("Your session has expired. Sign in again.", 401);

  const entry = { actor: staffActor(ctx), module, action: "EXPORT" as const };
  const failed = (reason: string, detail = "") => recordAuditSafely({ ...entry, status: "FAILED", description: `Tried to export ${EXPORTS[module].many}${detail}`, reason });
  if (!canExport(module, ctx.can)) {
    const message = `You do not have permission to export ${EXPORTS[module].many}.`;
    await failed(message);
    return error(message, 403);
  }
  if (!allowRequest(`export:${ctx.user.id}`, 10, 60_000)) {
    await failed("Too many exports.");
    return error("Too many exports. Wait a moment and try again.", 429);
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    await failed("The request was not valid.");
    return error("Choose a format and which records to export.", 400);
  }
  const { format, scope, filters } = parsed.data;

  // One at a time per user (on this instance): each holds its file in memory until it is sent.
  if (running.has(ctx.user.id)) {
    await failed("Another export was still running.");
    return error("Your previous export is still running. Wait for it to finish.", 429);
  }
  running.add(ctx.user.id);
  try {
    const tz = await getViewerTimeZone();
    const result = await buildExport(ctx, { module, format, scope: scope as ExportScope, params: searchParams(filters) }, tz, request.signal);
    // Recorded before anything is sent; if it can't be, there is no export.
    await recordAudit(prisma, { ...entry, description: `Exported ${countOf(module, result.count)} to ${FORMAT_NAMES[format]}: ${result.scopeText}` });

    const name = `${EXPORTS[module].fileName}_${calendarDateIn(tz)}.${format}`;
    const chunks = result.chunks.values();
    // Streamed: a large file can pass Vercel's size limit for buffered responses.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
    return new NextResponse(stream, {
      headers: { ...headers, "Content-Type": CONTENT_TYPES[format], "Content-Disposition": `attachment; filename="${name}"`, "X-Export-Count": String(result.count) },
    });
  } catch (e) {
    const detail = ` to ${FORMAT_NAMES[format]}: ${scope === "all" ? "all records" : "filtered results"}`;
    if (e instanceof AppError) {
      await failed(e.message, detail);
      return error(e.message, 422);
    }
    console.error("[export] failed", module, e);
    await failed("The export failed.", detail);
    return error("The export failed. Please try again.", 500);
  } finally {
    running.delete(ctx.user.id);
  }
}
