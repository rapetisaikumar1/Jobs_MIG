import { NextResponse, type NextRequest } from "next/server";
import { calendarDateIn, formatDateTime } from "@/lib/format";
import { allowRequest } from "@/lib/memory-rate-limit";
import { getViewerTimeZone } from "@/lib/request";
import { getStaffContext } from "@/modules/access-control/context";
import { canExportAuditLogs } from "@/modules/audit/catalog";
import { auditCsv } from "@/modules/audit/csv";
import { exportAuditLogs, parseAuditFilters } from "@/modules/audit/queries";
import { recordAudit, recordAuditSafely, staffActor } from "@/modules/audit/record";
import { prisma } from "@/lib/prisma";

const headers = { "Cache-Control": "no-store" };

/** Downloads the audit logs the caller may see, with the list's filters, as CSV. The export itself is recorded. */
export async function GET(request: NextRequest) {
  const ctx = await getStaffContext();
  if (!ctx) return new NextResponse("Unauthorized", { status: 401, headers });
  if (!allowRequest(`audit-export:${ctx.user.id}`, 10, 60_000)) return new NextResponse("Too many exports. Wait a moment and try again.", { status: 429, headers });
  const entry = { actor: staffActor(ctx), module: "audit-logs" as const, action: "EXPORT" as const };
  if (!canExportAuditLogs(ctx.can)) {
    await recordAuditSafely({ ...entry, status: "FAILED", description: "Tried to export audit logs", reason: "You do not have permission to perform this action." });
    return new NextResponse("Forbidden", { status: 403, headers });
  }
  try {
    const tz = await getViewerTimeZone();
    const filters = parseAuditFilters(Object.fromEntries(request.nextUrl.searchParams), ctx);
    const rows = await exportAuditLogs(ctx, filters, tz);
    await recordAudit(prisma, { ...entry, description: `Exported ${rows.length.toLocaleString("en-US")} audit log ${rows.length === 1 ? "entry" : "entries"} to CSV` });
    // Streamed: a full export can pass Vercel's size limit for buffered responses.
    return new NextResponse(new Blob([auditCsv(rows, (d) => formatDateTime(d, tz))]).stream(), {
      headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="audit-logs-${calendarDateIn(tz)}.csv"` },
    });
  } catch (error) {
    console.error("[audit] export failed", error);
    await recordAuditSafely({ ...entry, status: "FAILED", description: "Tried to export audit logs", reason: "The export failed." });
    return new NextResponse("The export failed. Please try again.", { status: 500, headers });
  }
}
