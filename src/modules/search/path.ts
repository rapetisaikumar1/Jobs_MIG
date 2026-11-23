// On its own so the top bar (on every admin page) doesn't load the filter definitions.
export const SEARCH_PATH = "/admin/search";

/** "jobs, candidates and applications" */
export function listText(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
