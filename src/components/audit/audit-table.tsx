"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { DetailList } from "@/components/shared/detail-list";
import { cn } from "@/lib/utils";
import type { AuditChange } from "@/modules/audit/catalog";

/** One entry, already formatted for the viewer (dates in their time zone, labels instead of codes). */
export type AuditTableRow = {
  id: string;
  date: string;
  time: string;
  dateTime: string;
  user: string;
  email: string | null;
  roles: string;
  module: string;
  action: string;
  failed: boolean;
  statusLabel: string;
  recordRef: string | null;
  recordName: string | null;
  description: string;
  reason: string | null;
  changes: AuditChange[];
  href: string | null;
};

function StatusBadge({ row }: { row: AuditTableRow }) {
  return <Badge tone={row.failed ? "danger" : "success"} dot>{row.statusLabel}</Badge>;
}

/** Audit log entries; each row opens to show its details and what changed. */
export function AuditTable({ rows }: { rows: AuditTableRow[] }) {
  const [open, setOpen] = React.useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <Table className="[&_td]:px-2.5 [&_th]:px-2.5 [&_td:first-child]:pl-4 [&_th:first-child]:pl-4">
      <THead>
        <TR>
          <TH>Date and time</TH>
          <TH className="hidden sm:table-cell">User</TH>
          <TH className="hidden min-[87.5rem]:table-cell">Role</TH>
          <TH className="hidden lg:table-cell">Module</TH>
          <TH className="hidden lg:table-cell">Action</TH>
          <TH className="hidden min-[87.5rem]:table-cell">Record</TH>
          <TH className="hidden md:table-cell">Description</TH>
          <TH className="hidden sm:table-cell">Status</TH>
          <TH className="w-10"><span className="sr-only">Details</span></TH>
        </TR>
      </THead>
      <TBody>
        {rows.map((row) => {
          const expanded = open.has(row.id);
          return (
            <React.Fragment key={row.id}>
              <TR
                className={cn("cursor-pointer", expanded && "border-b-0 bg-muted/30")}
                onClick={(e) => {
                  // Leave links, the button itself and text selection alone.
                  if ((e.target as HTMLElement).closest("a,button") || window.getSelection()?.toString()) return;
                  toggle(row.id);
                }}
              >
                <TD className="align-top sm:whitespace-nowrap">
                  <span className="block whitespace-nowrap">{row.date}</span>
                  <span className="block whitespace-nowrap text-xs text-muted-foreground">{row.time}</span>
                  {/* Narrow screens: hidden columns are summarised here. */}
                  <span className="mt-1.5 block font-medium [overflow-wrap:anywhere] sm:hidden">{row.user}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground [overflow-wrap:anywhere] md:hidden sm:max-w-40 sm:whitespace-normal">{row.description}</span>
                  <span className="mt-1.5 block sm:hidden"><StatusBadge row={row} /></span>
                </TD>
                <TD className="hidden align-top sm:table-cell">
                  <span className="block max-w-36 truncate font-medium min-[87.5rem]:max-w-28" title={row.user}>{row.user}</span>
                  <span className="block max-w-36 truncate text-xs text-muted-foreground min-[87.5rem]:hidden" title={row.roles}>{row.roles}</span>
                </TD>
                <TD className="hidden align-top min-[87.5rem]:table-cell"><span className="block max-w-24 truncate" title={row.roles}>{row.roles || "—"}</span></TD>
                <TD className="hidden whitespace-nowrap align-top lg:table-cell">{row.module}</TD>
                <TD className="hidden align-top lg:table-cell"><span className="block max-w-24">{row.action}</span></TD>
                <TD className="hidden align-top min-[87.5rem]:table-cell">
                  {row.recordRef || row.recordName ? (
                    <>
                      <span className="block max-w-32 truncate" title={row.recordRef ?? row.recordName ?? ""}>{row.recordRef ?? row.recordName}</span>
                      {row.recordRef && row.recordName && <span className="block max-w-32 truncate text-xs text-muted-foreground" title={row.recordName}>{row.recordName}</span>}
                    </>
                  ) : "—"}
                </TD>
                <TD className="hidden align-top md:table-cell"><span className="line-clamp-2 min-w-36 max-w-96 [overflow-wrap:anywhere]">{row.description}</span></TD>
                <TD className="hidden align-top sm:table-cell"><StatusBadge row={row} /></TD>
                <TD className="align-top text-right">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={`audit-${row.id}`}
                    aria-label={`${expanded ? "Hide" : "Show"} details: ${row.description}`}
                    onClick={() => toggle(row.id)}
                    className="cursor-pointer rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <ChevronDown className={cn("size-4 transition-transform", expanded && "rotate-180")} aria-hidden />
                  </button>
                </TD>
              </TR>
              {expanded && (
                <TR id={`audit-${row.id}`} className="bg-muted/30 hover:bg-muted/30">
                  <TD colSpan={9} className="pb-5 pt-1">
                    <div className="rounded-lg border bg-card p-4"><Details row={row} /></div>
                  </TD>
                </TR>
              )}
            </React.Fragment>
          );
        })}
      </TBody>
    </Table>
  );
}

function Details({ row }: { row: AuditTableRow }) {
  const record = [row.recordRef, row.recordName].filter(Boolean).join(" · ");
  return (
    <div className="space-y-5">
      <DetailList
        columns={3}
        items={[
          { label: "Description", value: row.description, wide: true },
          ...(row.reason ? [{ label: "Why it failed", value: <span className="text-destructive">{row.reason}</span>, wide: true }] : []),
          { label: "Date and time", value: row.dateTime },
          { label: "User", value: <>{row.user}{row.email && <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.email}</span>}</> },
          { label: "Role", value: row.roles },
          { label: "Module", value: row.module },
          { label: "Action", value: row.action },
          { label: "Status", value: <StatusBadge row={row} /> },
          { label: "Record", value: record && (row.href ? <Link href={row.href} className="underline underline-offset-2">{record}</Link> : record), wide: true },
        ]}
      />
      {row.changes.length > 0 && (
        <div>
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Changes</p>
          <div className="divide-y overflow-hidden rounded-md border text-sm">
            <div className="hidden grid-cols-[10rem_1fr_1fr] gap-4 bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid"><span>Field</span><span>Before</span><span>After</span></div>
            {row.changes.map((c) => (
              <div key={c.field} className="grid gap-x-4 gap-y-1 px-3 py-2 sm:grid-cols-[10rem_1fr_1fr]">
                <span className="font-medium sm:font-normal">{c.field}</span>
                {c.before === undefined && c.after === undefined ? (
                  <span className="text-muted-foreground sm:col-span-2">Changed (values are not kept in the log)</span>
                ) : (
                  <>
                    <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]"><span className="text-xs sm:hidden">Before: </span>{c.before ?? "—"}</span>
                    <span className="min-w-0 [overflow-wrap:anywhere]"><span className="text-xs text-muted-foreground sm:hidden">After: </span>{c.after ?? "—"}</span>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
