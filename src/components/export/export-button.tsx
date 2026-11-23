"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Download, FileSpreadsheet, FileText, X } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// Kept apart from modules/export/catalog, so the browser doesn't load the permission catalogue.
const NAMES = { jobs: ["job", "jobs"], "case-files": ["case file", "case files"], applications: ["application", "applications"] } as const;
const FILTERS = { jobs: ["q", "status", "client"], "case-files": ["q", "client"], applications: ["q", "job", "client", "status"] } as const;

type Props = {
  module: keyof typeof NAMES;
  /** Records in the list as it is now (with its filters). */
  total: number;
  /** Whether the list is filtered. */
  filtered: boolean;
};

type State = { step: "idle" } | { step: "working" } | { step: "done"; message: string } | { step: "error"; message: string };

/** Export button of a list page, with its dialog (format and which records). */
export function ExportButton({ module, total, filtered }: Props) {
  const searchParams = useSearchParams();
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const request = React.useRef<AbortController>(undefined);
  const [format, setFormat] = React.useState<"xlsx" | "csv">("xlsx");
  const [chosenScope, setScope] = React.useState<"all" | "filtered">("all");
  // The list's filters can change (or be cleared) while the dialog is open.
  const scope = filtered ? chosenScope : "all";
  const [state, setState] = React.useState<State>({ step: "idle" });
  const titleId = React.useId();
  const [one, many] = NAMES[module];
  const count = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const working = state.step === "working";

  function open() {
    setState({ step: "idle" });
    setScope(filtered ? "filtered" : "all");
    dialogRef.current?.showModal();
  }

  React.useEffect(() => () => request.current?.abort(), []);

  async function run() {
    const controller = new AbortController();
    request.current = controller;
    setState({ step: "working" });
    const filters = new URLSearchParams();
    if (scope === "filtered") for (const key of FILTERS[module]) for (const value of searchParams.getAll(key)) filters.append(key, value.slice(0, 200));
    try {
      const res = await fetch(`/api/admin/export/${module}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format, scope, filters: filters.toString() }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setState({ step: "error", message: body?.error ?? "The export failed. Please try again." });
        return;
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `export.${format}`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState({ step: "done", message: `${count(Number(res.headers.get("X-Export-Count")))} exported to ${name}.` });
    } catch {
      if (!controller.signal.aborted) setState({ step: "error", message: "The download was interrupted. Check your connection and try again." });
    }
  }

  return (
    <>
      <Button variant="outline" onClick={open} aria-haspopup="dialog"><Download aria-hidden /> Export</Button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        onMouseDown={(e) => { if (e.target === e.currentTarget && !working) dialogRef.current?.close(); }}
        // Closing cancels an export that is still running.
        onClose={() => request.current?.abort()}
        className="m-auto w-[calc(100%-2rem)] max-w-md overflow-hidden rounded-xl border bg-background text-foreground shadow-2xl backdrop:bg-black/40"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
            <h2 id={titleId} className="text-base font-semibold">Export {many}</h2>
            <button type="button" onClick={() => dialogRef.current?.close()} aria-label="Close" className="cursor-pointer rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
              <X className="size-4" />
            </button>
          </div>
          <fieldset disabled={working} className="space-y-5 px-5 py-5">
            <div role="radiogroup" aria-label="Format">
              <p className="mb-2 text-sm font-medium">Format</p>
              <div className="grid grid-cols-2 gap-2">
                <Choice name="format" checked={format === "xlsx"} onChange={() => setFormat("xlsx")} icon={<FileSpreadsheet />} label="Excel" hint=".xlsx" />
                <Choice name="format" checked={format === "csv"} onChange={() => setFormat("csv")} icon={<FileText />} label="CSV" hint=".csv" />
              </div>
            </div>
            <div role="radiogroup" aria-label="Records">
              <p className="mb-2 text-sm font-medium">Records</p>
              <div className="space-y-2">
                {filtered && <Choice name="scope" checked={scope === "filtered"} onChange={() => setScope("filtered")} label="Current results" hint={`${count(total)} matching the search and filters, on all pages`} />}
                <Choice name="scope" checked={scope === "all"} onChange={() => setScope("all")} label={`All ${many}`} hint={filtered ? `Every ${one} you can access, ignoring the search and filters` : `${count(total)} you can access, on all pages`} />
              </div>
            </div>
          </fieldset>
          {/* Always rendered, so screen readers announce the message when it appears. */}
          <div aria-live="polite" className="px-5 not-empty:pb-5">
            {state.step === "done" && <Alert variant="success" className="[overflow-wrap:anywhere]">{state.message}</Alert>}
            {state.step === "error" && <Alert variant="error">{state.message}</Alert>}
          </div>
          <div className="flex justify-end gap-2 border-t bg-surface px-5 py-3">
            <Button variant="outline" onClick={() => dialogRef.current?.close()}>{state.step === "done" ? "Close" : "Cancel"}</Button>
            <Button type="submit" loading={working}>{working ? "Exporting…" : "Export"}</Button>
          </div>
        </form>
      </dialog>
    </>
  );
}

function Choice({ name, checked, onChange, icon, label, hint }: { name: string; checked: boolean; onChange: () => void; icon?: React.ReactNode; label: string; hint: string }) {
  return (
    <label className={cn("flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring/30", checked ? "border-primary bg-muted/50" : "hover:bg-muted/50")}>
      <input type="radio" name={name} checked={checked} onChange={onChange} className="size-4 shrink-0 accent-primary" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
      {icon && <span className="shrink-0 text-muted-foreground [&_svg]:size-5" aria-hidden>{icon}</span>}
    </label>
  );
}
