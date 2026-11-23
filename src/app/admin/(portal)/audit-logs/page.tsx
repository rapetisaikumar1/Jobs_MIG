import type { Metadata } from "next";
import Link from "next/link";
import { Download, ScrollText } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { AuditTable, type AuditTableRow } from "@/components/audit/audit-table";
import { LiveSearchForm } from "@/components/forms/live-search-form";
import { MobileFilterToggle } from "@/components/jobs/mobile-filter-toggle";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Pagination, redirectPastLastPage } from "@/components/shared/pagination";
import { formatDate, formatDateTime } from "@/lib/format";
import { DEFAULT_PAGE_SIZE, parsePage, type SearchParams } from "@/lib/pagination";
import { getViewerTimeZone } from "@/lib/request";
import { requireStaff } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import { AUDIT_ACTIONS, AUDIT_LOGS_PATH, AUDIT_MODULES, AUDIT_STATUSES, canExportAuditLogs } from "@/modules/audit/catalog";
import { AUDIT_COUNT_LIMIT, AUDIT_EXPORT_LIMIT, auditFilterOptions, hasAuditFilters, listAuditLogs, parseAuditFilters } from "@/modules/audit/queries";

export const metadata: Metadata = { title: "Audit Logs" };

const label = (map: Record<string, string>, code: string) => (Object.hasOwn(map, code) ? map[code] : code);

export default async function AuditLogsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requireStaff(PERMISSIONS.AUDIT_LOG_VIEW_ALL, PERMISSIONS.AUDIT_LOG_VIEW_OWN);
  const viewAll = ctx.can(PERMISSIONS.AUDIT_LOG_VIEW_ALL);
  const params = await searchParams;
  const page = parsePage(params.page);
  const f = parseAuditFilters(params, ctx);
  const tz = await getViewerTimeZone();
  const [{ total, more, rows }, options] = await Promise.all([listAuditLogs(ctx, f, { page, pageSize: DEFAULT_PAGE_SIZE, timeZone: tz }), auditFilterOptions(ctx)]);
  redirectPastLastPage(AUDIT_LOGS_PATH, params, page, DEFAULT_PAGE_SIZE, total);

  // Only valid filters are carried into the export.
  const exportParams = new URLSearchParams();
  const { oldestFirst, ...values } = f;
  for (const [key, value] of Object.entries(values)) if (value) exportParams.set(key, value);
  if (oldestFirst) exportParams.set("sort", "oldest");
  const filtered = hasAuditFilters(f);

  const tableRows: AuditTableRow[] = rows.map((r) => ({
    id: r.id,
    date: formatDate(r.createdAt, tz),
    time: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: tz }).format(r.createdAt),
    dateTime: formatDateTime(r.createdAt, tz),
    user: r.actorName,
    email: r.actorEmail,
    roles: r.actorRoles.join(", "),
    module: label(AUDIT_MODULES, r.module),
    action: label(AUDIT_ACTIONS, r.action),
    failed: r.status === "FAILED",
    statusLabel: label(AUDIT_STATUSES, r.status),
    recordRef: r.recordRef,
    recordName: r.recordName,
    description: r.description,
    reason: r.reason,
    changes: r.changes,
    href: r.href,
  }));

  const choices = (map: Record<string, string>) => Object.entries(map).map(([value, text]) => <option key={value} value={value}>{text}</option>);

  return (
    <>
      <PageHeader
        title="Audit Logs"
        description={viewAll ? "Who did what, when, and whether it worked. Entries can't be edited or deleted." : "Your own activity. Entries can't be edited or deleted."}
        actions={
          canExportAuditLogs(ctx.can) && total > 0 && (
            <a href={`/api/admin/audit-logs/export?${exportParams}`} download className={buttonVariants({ variant: "outline" })}><Download aria-hidden /> Export CSV{more && ` (first ${AUDIT_EXPORT_LIMIT.toLocaleString("en-US")})`}</a>
          )
        }
      />
      <LiveSearchForm className="mb-5 space-y-2 rounded-xl border bg-card p-3 shadow-xs">
        <Input name="q" defaultValue={f.q} placeholder={viewAll ? "User name, record ID or keyword" : "Record ID or keyword"} maxLength={100} aria-label="Search audit logs" />
        <MobileFilterToggle>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            <label className="flex min-w-0 items-center gap-2"><span className="w-9 shrink-0 text-xs text-muted-foreground">From</span><Input name="from" type="date" defaultValue={f.from} className="min-w-0" /></label>
            <label className="flex min-w-0 items-center gap-2"><span className="w-9 shrink-0 text-xs text-muted-foreground lg:w-5">To</span><Input name="to" type="date" defaultValue={f.to} className="min-w-0" /></label>
            {viewAll && (
              <>
                <Select name="user" defaultValue={f.user ?? ""} aria-label="User">
                  <option value="">All users</option>
                  {options.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </Select>
                <Select name="role" defaultValue={f.role ?? ""} aria-label="User role">
                  <option value="">All roles</option>
                  {options.roles.map((r) => <option key={r} value={r}>{r}</option>)}
                </Select>
              </>
            )}
            <Select name="module" defaultValue={f.module ?? ""} aria-label="Module"><option value="">All modules</option>{choices(AUDIT_MODULES)}</Select>
            <Select name="action" defaultValue={f.action ?? ""} aria-label="Action type"><option value="">All actions</option>{choices(AUDIT_ACTIONS)}</Select>
            <Select name="status" defaultValue={f.status ?? ""} aria-label="Status"><option value="">All statuses</option>{choices(AUDIT_STATUSES)}</Select>
            <Select name="sort" defaultValue={oldestFirst ? "oldest" : ""} aria-label="Sort"><option value="">Newest first</option><option value="oldest">Oldest first</option></Select>
          </div>
        </MobileFilterToggle>
        <noscript><Button type="submit" variant="outline">Filter</Button></noscript>
      </LiveSearchForm>
      <p className="mb-3 flex flex-wrap gap-x-2 text-sm text-muted-foreground" role="status">
        <span>{more ? `More than ${AUDIT_COUNT_LIMIT.toLocaleString("en-US")} entries; the first ${AUDIT_COUNT_LIMIT.toLocaleString("en-US")} can be paged through. Narrow the filters to reach the rest.` : `${total.toLocaleString("en-US")} ${total === 1 ? "entry" : "entries"}`}</span>
        {filtered && <Link href={AUDIT_LOGS_PATH} className="underline hover:text-foreground">Clear filters</Link>}
      </p>
      {rows.length ? (
        <div className="overflow-hidden rounded-xl border bg-card shadow-xs"><AuditTable rows={tableRows} /></div>
      ) : (
        <EmptyState icon={<ScrollText />} title={filtered ? "No entries match" : "No activity yet"} description={filtered ? "Adjust the search, dates or filters." : "Actions are recorded here automatically."} />
      )}
      <Pagination basePath={AUDIT_LOGS_PATH} params={params} page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} />
    </>
  );
}
