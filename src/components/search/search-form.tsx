"use client";

import * as React from "react";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import { ChevronDown, Search, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { FilterSection } from "@/components/forms/filter-section";
import { TagInput } from "@/components/forms/tag-input";
import { CA_PROVINCES, US_STATES } from "@/config/locations";
import { cn } from "@/lib/utils";
import {
  FILTER_GROUP_LABELS,
  FILTERS,
  hasFilters,
  listText,
  searchHref,
  type FilterGroup,
  type FilterKey,
  type SearchFilters,
  type SearchRequest,
} from "@/modules/search/filters";

/** What to show in the form: only filters the user may use, for the section being viewed. */
export type SearchFormProps = {
  request: SearchRequest;
  available: FilterKey[];
  sources: { id: string; name: string }[];
  creators: { id: string; name: string }[];
  roles: { id: string; name: string }[];
  initiallyOpen: boolean;
};

type Section = { title: string; groups: FilterGroup[]; hint?: string };

const COMMON: Section = {
  title: "Common filters",
  groups: ["common"],
  hint: "Location and skills are the job's for jobs and case files, and the candidate's for everything else. Dates are when a job, case file or user was added, and when the candidate applied for everything else.",
};

/** Filters for particular sections, each in its own collapsible group. */
const SPECIFIC: Section[] = [
  { title: "Jobs", groups: ["jobs"] },
  { title: "Applications and candidates", groups: ["applications", "candidates"], hint: "Candidate details as submitted with the application." },
  { title: "", groups: ["documents", "sources", "users", "roles"] },
];

const RANGES: [FilterKey, FilterKey, string][] = [
  ["from", "to", "“Date from” must be on or before “Date to”."],
  ["deadlineFrom", "deadlineTo", "“Deadline from” must be on or before “Deadline to”."],
  ["expMin", "expMax", "“Experience from” must be less than or equal to “Experience to”."],
];

export function SearchForm(props: SearchFormProps) {
  const [open, setOpen] = React.useState(props.initiallyOpen);
  // "Advanced filters" in the top-bar search can be followed while this page is already showing.
  React.useEffect(() => {
    if (props.initiallyOpen) setOpen(true);
  }, [props.initiallyOpen]);
  // A new URL (applied, cleared, a chip removed, back button) resets the fields to match it.
  const [resets, setResets] = React.useState(0);
  return <Fields key={`${searchHref(props.request)}#${resets}`} {...props} open={open} setOpen={setOpen} reset={() => setResets((n) => n + 1)} />;
}

function Fields({ request, available, sources, creators, roles, open, setOpen, reset }: SearchFormProps & { open: boolean; setOpen: (open: boolean) => void; reset: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  const [country, setCountry] = React.useState(request.filters.country ?? "");
  const [skills, setSkills] = React.useState(request.filters.skills?.split(",") ?? []);
  const [error, setError] = React.useState<string | null>(null);
  const active = available.filter((k) => request.filters[k] !== undefined).length;

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    const filters: SearchFilters = {};
    for (const key of available) if (value(key)) filters[key] = value(key);
    for (const [low, high, message] of RANGES) {
      const [a, b] = [filters[low], filters[high]];
      if (a && b && (low === "expMin" ? Number(a) > Number(b) : a > b)) {
        setError(message);
        setOpen(true);
        return;
      }
    }
    setError(null);
    // Bring the results up; the applied filters stay listed above them.
    setOpen(false);
    startTransition(() => router.push(searchHref({ ...request, q: value("q"), filters }), { scroll: false }));
  }

  function clear() {
    reset(); // also drops choices not applied yet
    if (hasFilters(request.filters)) startTransition(() => router.push(searchHref(request, { filters: {} }), { scroll: false }));
  }

  const select = (key: FilterKey, options: { value: string; label: string }[], any = "Any") => (
    <Select id={`f-${key}`} name={key} defaultValue={request.filters[key] ?? ""}>
      <option value="">{any}</option>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>
  );

  function control(key: FilterKey) {
    const value = request.filters[key] ?? "";
    switch (key) {
      case "from": case "to": case "deadlineFrom": case "deadlineTo":
        return <Input id={`f-${key}`} name={key} type="date" defaultValue={value} />;
      case "experience": case "notice":
        return <Input id={`f-${key}`} name={key} type="number" inputMode="numeric" min={0} max={key === "notice" ? 365 : 60} step={1} defaultValue={value} />;
      case "expMin": case "expMax":
        return <Input id={`f-${key}`} name={key} type="number" inputMode="decimal" min={0} max={60} step="any" placeholder="Years" defaultValue={value} />;
      case "city":
        return <Input id={`f-${key}`} name={key} maxLength={100} defaultValue={value} />;
      case "endClient":
        return <Input id={`f-${key}`} name={key} maxLength={150} autoComplete="off" defaultValue={value} />;
      case "job":
        return <Input id={`f-${key}`} name={key} maxLength={30} placeholder="MIG-JOB-000001" defaultValue={value} />;
      case "skills":
        return (
          <>
            <TagInput id="f-skills" value={skills} onChange={setSkills} max={10} placeholder="Add a skill, press Enter" />
            <input type="hidden" name="skills" value={skills.join(",")} />
          </>
        );
      case "country":
        return (
          <Select id="f-country" name="country" value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">Any</option>
            {Object.entries(FILTERS.country.options!).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </Select>
        );
      case "state":
        return (
          <Select id="f-state" name="state" defaultValue={value} key={country} disabled={country === "OTHER"}>
            <option value="">Any</option>
            {country !== "CA" && <optgroup label="United States">{US_STATES.map((r) => <option key={r.code} value={r.code}>{r.name}</option>)}</optgroup>}
            {country !== "US" && <optgroup label="Canada">{CA_PROVINCES.map((r) => <option key={r.code} value={r.code}>{r.name}</option>)}</optgroup>}
          </Select>
        );
      case "source":
        return select(key, [{ value: "none", label: "No source" }, ...sources.map((s) => ({ value: s.id, label: s.name }))]);
      case "createdBy":
        return select(key, creators.map((s) => ({ value: s.id, label: s.name })));
      case "role":
        return select(key, roles.map((s) => ({ value: s.id, label: s.name })));
      default:
        return select(key, Object.entries(FILTERS[key].options ?? {}).map(([v, label]) => ({ value: v, label })));
    }
  }

  const keysOf = (section: Section) => available.filter((k) => section.groups.includes(FILTERS[k].group));
  const common = keysOf(COMMON);
  const specific = SPECIFIC.map((section) => {
    const keys = keysOf(section);
    const title = section.title || listText(section.groups.filter((g) => keys.some((k) => FILTERS[k].group === g)).map((g) => FILTER_GROUP_LABELS[g]));
    return { ...section, keys, title, active: keys.filter((k) => request.filters[k] !== undefined).length };
  }).filter((section) => section.keys.length);

  const fields = (keys: FilterKey[], hint?: string) => (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {keys.map((key) => (
          <div key={key} className={cn("min-w-0 space-y-1.5", key === "skills" && "col-span-2", key === "city" && "col-span-2 lg:col-span-1")}>
            <label htmlFor={`f-${key}`} className="block text-xs font-medium text-muted-foreground">{FILTERS[key].label}</label>
            {control(key)}
          </div>
        ))}
      </div>
      {hint && <p className="mt-2.5 text-xs text-muted-foreground">{hint}</p>}
    </>
  );

  return (
    <form
      role="search"
      onSubmit={submit}
      // Show the field the browser is about to point at, if its group is collapsed.
      onInvalidCapture={(e) => {
        flushSync(() => setOpen(true));
        (e.target as HTMLElement).closest("details")?.setAttribute("open", "");
      }}
      className="mb-5 rounded-xl border bg-card shadow-xs">
      <div className="flex flex-wrap items-center gap-2 p-3">
        <div className="relative min-w-0 flex-1 basis-full sm:basis-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input name="q" type="search" defaultValue={request.q} maxLength={100} placeholder="Name, ID, email, phone, skill or keyword" aria-label="Search" className="h-10 pl-9" />
        </div>
        {available.length > 0 && (
          <Button variant="outline" className="h-10 flex-1 sm:flex-none" aria-expanded={open} aria-controls="search-filters" onClick={() => setOpen(!open)}>
            <SlidersHorizontal aria-hidden /> Advanced filters
            {active > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-5 text-primary-foreground">{active}</span>}
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} aria-hidden />
          </Button>
        )}
        <Button type="submit" className="h-10 flex-1 sm:flex-none" loading={pending && !open}>Search</Button>
      </div>

      {/* Kept mounted while collapsed, so a search from the box above keeps the applied filters. */}
      <div id="search-filters" hidden={!open} className="border-t">
        <div className="divide-y">
          {common.length > 0 && (
            <fieldset className="p-4">
              <legend className="sr-only">{COMMON.title}</legend>
              {/* Only worth explaining when jobs and candidates are searched together. */}
              {fields(common, !request.type && available.includes("appStatus") ? COMMON.hint : undefined)}
            </fieldset>
          )}
          {specific.map((section) => (
            // Open when it has applied filters, or when there is little else to show.
            <FilterSection key={section.title} initialOpen={section.active > 0 || !!request.type || specific.length === 1} className="group">
              <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium hover:bg-muted/50 [&::-webkit-details-marker]:hidden">
                <ChevronDown className="size-4 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0" aria-hidden />
                {section.title}
                {section.active > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-5 text-primary-foreground">{section.active}</span>}
              </summary>
              <div className="px-4 pb-4 pt-1">{fields(section.keys, section.hint)}</div>
            </FilterSection>
          ))}
        </div>
        {error && <p role="alert" className="border-t px-4 py-2.5 text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 rounded-b-xl border-t bg-surface px-4 py-3">
          <Button variant="outline" onClick={clear} disabled={pending}>Clear filters</Button>
          <Button type="submit" loading={pending}>Apply filters</Button>
        </div>
      </div>
    </form>
  );
}
