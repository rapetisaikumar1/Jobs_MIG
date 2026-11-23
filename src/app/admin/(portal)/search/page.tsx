import * as React from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Search, SearchX, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Pagination, redirectPastLastPage } from "@/components/shared/pagination";
import { Avatar } from "@/components/shared/avatar";
import { ModuleIcon } from "@/components/search/module-icon";
import { SearchForm } from "@/components/search/search-form";
import { cn } from "@/lib/utils";
import { formatCalendarDate, formatDate } from "@/lib/format";
import { DEFAULT_PAGE_SIZE, param, parsePage, type SearchParams } from "@/lib/pagination";
import { getViewerTimeZone } from "@/lib/request";
import { requireStaff, type StaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import {
  FILTER_KEYS,
  FILTERS,
  hasFilters,
  listText,
  MODULE_LABELS,
  parseSearchRequest,
  permittedFilters,
  permittedModules,
  SEARCH_PATH,
  searchHref,
  type FilterKey,
  type SearchGroup,
  type SearchHit,
  type SearchModule,
  type SearchRequest,
} from "@/modules/search/filters";
import { loadFilterOptions, searchAll, type SearchFilterOptions } from "@/modules/search/queries";
import { allowSearch } from "@/modules/search/rate-limit";

export const metadata: Metadata = { title: "Search" };

const PREVIEW = 5;

export default async function SearchPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requireStaff(PERMISSIONS.SEARCH_GLOBAL);
  const params = await searchParams;
  const request = parseSearchRequest(params, ctx.can);
  const options = await loadFilterOptions(ctx);
  const started = !!request.q || hasFilters(request.filters);
  const labels = permittedModules(ctx.can).map((m) => MODULE_LABELS[m]);

  return (
    <>
      <PageHeader title="Search" description={`Searches ${listText(labels).toLowerCase()}.`} />
      <SearchForm
        request={request}
        available={permittedFilters(ctx.can).filter((k) => !request.type || FILTERS[k].modules.includes(request.type))}
        {...options}
        initiallyOpen={param(params, "filters") === "1"}
      />
      <ActiveFilters request={request} options={options} />
      {started ? (
        <React.Suspense key={JSON.stringify([request, params.page])} fallback={<ResultsSkeleton />}>
          <Results ctx={ctx} request={request} params={params} />
        </React.Suspense>
      ) : (
        <EmptyState icon={<Search />} title="Search the admin portal" description="Enter a name, ID, email, phone number, skill or keyword, or use the advanced filters on their own." />
      )}
    </>
  );
}

/** Applied filters, each removable on its own. */
function ActiveFilters({ request, options }: { request: SearchRequest; options: SearchFilterOptions }) {
  const keys = FILTER_KEYS.filter((k) => request.filters[k] !== undefined);
  if (!keys.length) return null;
  const choices: Partial<Record<FilterKey, { id: string; name: string }[]>> = { source: options.sources, createdBy: options.creators, role: options.roles };
  const text = (key: FilterKey) => {
    const value = request.filters[key]!;
    if (choices[key]) return choices[key].find((c) => c.id === value)?.name ?? FILTERS[key].options?.[value] ?? "Unknown";
    if (key === "from" || key === "to" || key === "deadlineFrom" || key === "deadlineTo") return formatCalendarDate(value, "medium");
    if (key === "skills") return value.split(",").join(", ");
    return FILTERS[key].options?.[value] ?? value;
  };
  return (
    <ul className="-mt-1 mb-5 flex flex-wrap items-center gap-2" aria-label="Applied filters">
      {keys.map((key) => {
        const rest = { ...request.filters };
        delete rest[key];
        return (
          <li key={key}>
            <Link
              href={searchHref(request, { filters: rest })}
              scroll={false}
              title={`Remove filter: ${FILTERS[key].label}`}
              className="inline-flex max-w-72 items-center gap-1.5 rounded-full border bg-card py-1 pl-3 pr-2 text-xs hover:bg-muted"
            >
              <span className="truncate"><span className="text-muted-foreground">{FILTERS[key].label}:</span> <span className="font-medium">{text(key)}</span></span>
              <X className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="sr-only">(remove)</span>
            </Link>
          </li>
        );
      })}
      <li><Link href={searchHref(request, { filters: {} })} scroll={false} className="px-1 text-xs text-muted-foreground underline hover:text-foreground">Clear all</Link></li>
    </ul>
  );
}

async function Results({ ctx, request, params }: { ctx: StaffContext; request: SearchRequest; params: SearchParams }) {
  if (!allowSearch(ctx.user.id)) {
    return <EmptyState icon={<Search />} title="Too many searches" description="Wait a moment, then search again." />;
  }
  const page = parsePage(params.page);
  const tz = await getViewerTimeZone();
  const { total, groups } = await searchAll(ctx, request, { timeZone: tz, page, pageSize: DEFAULT_PAGE_SIZE, preview: PREVIEW });
  const found = groups.filter((g) => g.total > 0);
  const current = request.type ? groups.find((g) => g.module === request.type) : undefined;
  // Links built from the cleaned request: the "filters=1" opener and ignored values are dropped.
  const cleaned = Object.fromEntries(new URL(searchHref(request), "http://localhost").searchParams) as SearchParams;
  if (current) redirectPastLastPage(SEARCH_PATH, cleaned, page, DEFAULT_PAGE_SIZE, current.total);
  const shown = current ? current.total : total;

  return (
    <section aria-label="Search results">
      {(found.length > 0 || current) && (
        <nav aria-label="Result sections" className="mb-4 flex flex-wrap gap-1.5">
          <Tab href={searchHref(request, { type: null })} active={!request.type} label="All" count={total} />
          {groups.filter((g) => g.total > 0 || g.module === request.type).map((g) => (
            <Tab key={g.module} href={searchHref(request, { type: g.module })} active={request.type === g.module} label={MODULE_LABELS[g.module]} count={g.total} />
          ))}
        </nav>
      )}
      <p role="status" className="mb-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">
        <span className="font-medium text-foreground">{shown.toLocaleString("en-US")} {shown === 1 ? "result" : "results"}</span>
        {request.q && <> for “{request.q}”</>}
        {current && <> in {MODULE_LABELS[current.module]}</>}
      </p>

      {shown === 0 ? (
        <EmptyState
          icon={<SearchX />}
          title="No results found"
          description={
            groups.length === 0
              ? "No single section has all of the filters you chose. Remove one and try again."
              : hasFilters(request.filters)
                ? "Remove a filter, or try different or fewer words."
                : "Check the spelling, or try different or fewer words."
          }
        />
      ) : current ? (
        <>
          <HitList module={current.module} hits={current.hits} tz={tz} />
          <Pagination basePath={SEARCH_PATH} params={cleaned} page={page} pageSize={DEFAULT_PAGE_SIZE} total={current.total} />
        </>
      ) : (
        <div className="space-y-6">
          {found.map((g) => <Group key={g.module} group={g} request={request} tz={tz} />)}
        </div>
      )}
    </section>
  );
}

function Tab({ href, active, label, count }: { href: string; active: boolean; label: string; count: number }) {
  return (
    <Link
      href={href}
      scroll={false}
      aria-current={active ? "page" : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
        active ? "border-primary bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {label} <span className={cn("text-xs tabular-nums", active && "opacity-90")}>{count.toLocaleString("en-US")}</span>
    </Link>
  );
}

function Group({ group, request, tz }: { group: SearchGroup; request: SearchRequest; tz: string }) {
  const label = MODULE_LABELS[group.module];
  return (
    <section aria-labelledby={`group-${group.module}`}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 id={`group-${group.module}`} className="flex items-center gap-2 text-sm font-semibold">
          <ModuleIcon module={group.module} className="size-4 text-muted-foreground" /> {label}
          <span className="font-normal tabular-nums text-muted-foreground">{group.total.toLocaleString("en-US")}</span>
        </h2>
        {group.total > group.hits.length && (
          <Link href={searchHref(request, { type: group.module })} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground hover:underline">
            View all <span className="sr-only">{label}</span> <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        )}
      </div>
      <HitList module={group.module} hits={group.hits} tz={tz} />
    </section>
  );
}

function HitList({ module, hits, tz }: { module: SearchModule; hits: SearchHit[]; tz: string }) {
  const isPerson = module === "candidates" || module === "applications" || module === "users";
  return (
    <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
      {hits.map((hit) => (
        <li key={hit.id}>
          <Link href={hit.href} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50 focus-visible:-outline-offset-2">
            {isPerson ? (
              <Avatar name={hit.title} size="sm" />
            ) : (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-surface text-muted-foreground"><ModuleIcon module={module} className="size-4" /></span>
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium" title={hit.title}>{hit.title}</span>
              {hit.details.length > 0 && <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:line-clamp-1">{hit.details.join(" · ")}</span>}
            </span>
            <span className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-4">
              {hit.badge && <Badge tone={hit.badge.tone} dot>{hit.badge.label}</Badge>}
              {hit.date && <span className="hidden w-24 text-right text-xs text-muted-foreground md:block">{formatDate(hit.date, tz)}</span>}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function ResultsSkeleton() {
  return (
    <div role="status" aria-label="Searching">
      <div className="mb-4 flex gap-1.5" aria-hidden>{[16, 24, 28, 24].map((w, i) => <div key={i} className="h-8 animate-pulse rounded-full bg-muted" style={{ width: `${w * 4}px` }} />)}</div>
      <div className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs" aria-hidden>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex animate-pulse items-center gap-3 px-4 py-3">
            <div className="size-8 rounded-md bg-muted" />
            <div className="flex-1 space-y-2"><div className="h-3 w-1/4 rounded bg-muted" /><div className="h-2.5 w-1/2 rounded bg-muted" /></div>
          </div>
        ))}
      </div>
    </div>
  );
}
