"use client";

import * as React from "react";
import Link from "next/link";
import { AlertCircle, ArrowRight, Loader2, Search, SlidersHorizontal, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ModuleIcon } from "@/components/search/module-icon";
import { cn } from "@/lib/utils";
import type { QuickSearchResponse } from "@/modules/search/filters";
import { listText, SEARCH_PATH } from "@/modules/search/path";

const DELAY_MS = 250;
const MIN_LENGTH = 2;

type Results =
  | { state: "idle" }
  | { state: "loading"; groups: QuickSearchResponse["groups"] }
  | { state: "done"; q: string; groups: QuickSearchResponse["groups"] }
  | { state: "error"; message: string };

/** Admin top-bar search: opens a search window covering every section the user may search. */
export function GlobalSearch({ sections }: { sections: string[] }) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const [q, setQ] = React.useState("");
  const [results, setResults] = React.useState<Results>({ state: "idle" });
  const [active, setActive] = React.useState(-1);
  const [attempt, setAttempt] = React.useState(0);
  const [isMac, setIsMac] = React.useState(false);
  const term = q.replace(/\s+/g, " ").trim();

  const open = React.useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    // On the results page, continue from the search being shown.
    if (window.location.pathname === SEARCH_PATH) setQ(new URLSearchParams(window.location.search).get("q") ?? "");
    dialog.showModal();
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const close = React.useCallback(() => dialogRef.current?.close(), []);

  React.useEffect(() => {
    setIsMac(/Mac|iPhone|iPad/.test(navigator.platform));
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        open();
      }
    }
    document.addEventListener("keydown", onKey);
    window.addEventListener("popstate", close); // back / forward while the window is open
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", close);
    };
  }, [open, close]);

  React.useEffect(() => {
    setActive(-1);
    if (term.length < MIN_LENGTH) {
      setResults({ state: "idle" });
      return;
    }
    const controller = new AbortController();
    setResults((r) => ({ state: "loading", groups: r.state === "done" || r.state === "loading" ? r.groups : [] }));
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/search?${new URLSearchParams({ q: term })}`, { signal: controller.signal });
        const body = await res.json();
        if (controller.signal.aborted) return;
        setActive(-1); // the rows it pointed at may have changed
        if (res.ok) setResults({ state: "done", q: term, groups: (body as QuickSearchResponse).groups });
        else setResults({ state: "error", message: body.error ?? "Search is unavailable right now." });
      } catch {
        if (!controller.signal.aborted) setResults({ state: "error", message: "Couldn't reach the server. Check your connection and try again." });
      }
    }, DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term, attempt]);

  const groups = results.state === "done" || results.state === "loading" ? results.groups : [];
  const hits = groups.flatMap((g) => g.hits.map((hit) => ({ module: g.module, hit })));
  const allHref = `${SEARCH_PATH}?${new URLSearchParams({ q: term })}`;
  const filtersHref = `${SEARCH_PATH}?${new URLSearchParams({ ...(term ? { q: term } : {}), filters: "1" })}`;
  const empty = results.state === "done" && hits.length === 0;

  function move(to: number) {
    setActive(to);
    listRef.current?.querySelector(`#search-option-${to}`)?.scrollIntoView({ block: "nearest" });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" && hits.length) {
      e.preventDefault();
      move(Math.min(active + 1, hits.length - 1));
    } else if (e.key === "ArrowUp" && hits.length) {
      e.preventDefault();
      move(Math.max(active - 1, -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Clicking the links themselves shows the page progress bar, as for any other link.
      const target = active >= 0 ? `#search-option-${active}` : term ? "[data-search-all]" : null;
      if (target) dialogRef.current?.querySelector<HTMLAnchorElement>(target)?.click();
    }
  }

  let index = -1;
  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-haspopup="dialog"
        className="flex h-9 w-full min-w-0 max-w-md cursor-pointer items-center gap-2 rounded-lg border border-transparent bg-muted px-3 text-left text-sm text-muted-foreground transition-colors hover:border-input hover:bg-background"
      >
        <Search className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">Search anything…</span>
        <kbd className="hidden shrink-0 rounded border bg-background px-1.5 py-0.5 font-sans text-[11px] font-medium sm:block" aria-hidden>{isMac ? "⌘K" : "Ctrl K"}</kbd>
      </button>

      <dialog
        ref={dialogRef}
        aria-label="Search"
        // A click on the dialog element itself is a click on the backdrop.
        onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
        className="m-0 h-dvh max-h-none w-full max-w-none overflow-hidden bg-background text-foreground backdrop:bg-black/40 sm:mx-auto sm:mt-[10vh] sm:h-fit sm:max-h-[75vh] sm:max-w-2xl sm:rounded-xl sm:border sm:shadow-2xl"
      >
        <div className="flex h-full flex-col sm:h-auto sm:max-h-[75vh]">
          <div className="flex shrink-0 items-center gap-3 border-b px-4">
            {results.state === "loading" ? (
              <Loader2 className="size-5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            ) : (
              <Search className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <input
              ref={inputRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={onKeyDown}
              maxLength={100}
              placeholder="Search anything…"
              aria-label="Search anything"
              role="combobox"
              aria-expanded={hits.length > 0}
              aria-controls="search-options"
              aria-activedescendant={active >= 0 ? `search-option-${active}` : undefined}
              autoComplete="off"
              enterKeyHint="search"
              className="h-14 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground/80"
            />
            <button type="button" onClick={close} aria-label="Close search" className="cursor-pointer rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
              <X className="size-4" />
            </button>
          </div>

          <div ref={listRef} className="min-h-0 flex-auto overflow-y-auto overscroll-contain">
            {results.state === "idle" && (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">
                {term ? "Keep typing to search." : <>Find {listText(sections)} by name, ID, email, phone, skill or keyword.</>}
              </p>
            )}
            {results.state === "loading" && hits.length === 0 && (
              <div className="space-y-4 p-4" aria-hidden>
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex animate-pulse items-center gap-3">
                    <div className="size-8 rounded-md bg-muted" />
                    <div className="flex-1 space-y-2"><div className="h-3 w-1/3 rounded bg-muted" /><div className="h-2.5 w-2/3 rounded bg-muted" /></div>
                  </div>
                ))}
              </div>
            )}
            {results.state === "error" && (
              <div role="alert" className="flex flex-col items-center gap-3 px-5 py-8 text-center text-sm">
                <AlertCircle className="size-6 text-destructive" aria-hidden />
                <p>{results.message}</p>
                <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
              </div>
            )}
            {empty && (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">No results for “{term}”. Check the spelling or try fewer words.</p>
            )}
            <div id="search-options" className={cn(results.state === "loading" && "opacity-60")}>
              {groups.map((group) => (
                <div key={group.module} className="py-1.5 not-first:border-t">
                  <div className="flex items-center justify-between px-4 pb-1 pt-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground" aria-hidden>{group.label}</p>
                    {group.more && (
                      <Link href={`${allHref}&type=${group.module}`} prefetch={false} onClick={close} className="text-xs text-muted-foreground hover:text-foreground hover:underline">See all</Link>
                    )}
                  </div>
                  <div role="listbox" aria-label={group.label}>
                  {group.hits.map((hit) => {
                    const i = ++index;
                    return (
                      <Link
                        key={hit.id}
                        id={`search-option-${i}`}
                        href={hit.href}
                        prefetch={false}
                        role="option"
                        aria-selected={i === active}
                        tabIndex={-1}
                        onMouseMove={() => setActive(i)}
                        onClick={close}
                        className={cn("mx-2 flex items-center gap-3 rounded-lg px-2 py-2", i === active && "bg-muted")}
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-surface text-muted-foreground"><ModuleIcon module={group.module} className="size-4" /></span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{hit.title}</span>
                          {hit.details.length > 0 && <span className="block truncate text-xs text-muted-foreground">{hit.details.join(" · ")}</span>}
                        </span>
                        {hit.badge && <Badge tone={hit.badge.tone} className="hidden sm:inline-flex">{hit.badge.label}</Badge>}
                      </Link>
                    );
                  })}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <span className="sr-only" aria-live="polite">
            {results.state === "done" ? (hits.length ? `${hits.length} results shown` : "No results") : results.state === "loading" ? "Searching" : ""}
          </span>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-surface px-3 py-2.5">
            <Link href={filtersHref} prefetch={false} onClick={close} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "hover:bg-muted")}>
              <SlidersHorizontal aria-hidden /> Advanced filters
            </Link>
            {term && (
              <Link data-search-all href={allHref} prefetch={false} onClick={close} className={buttonVariants({ size: "sm" })}>
                View all results <ArrowRight aria-hidden />
              </Link>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}
