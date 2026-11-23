import { NextResponse, type NextRequest } from "next/server";
import { stripControlChars } from "@/lib/utils";
import { getStaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import { cleanQuery, MODULE_LABELS, type QuickSearchResponse } from "@/modules/search/filters";
import { searchQuick } from "@/modules/search/queries";
import { allowSearch } from "@/modules/search/rate-limit";

const headers = { "Cache-Control": "no-store" };
const error = (message: string, status: number) => NextResponse.json({ error: message }, { status, headers });

/** Top-bar search: the first matches in each section the caller may search. */
export async function GET(request: NextRequest) {
  const ctx = await getStaffContext();
  if (!ctx) return error("Your session has expired. Sign in again.", 401);
  if (!ctx.can(PERMISSIONS.SEARCH_GLOBAL)) return error("You do not have access to search.", 403);
  if (!allowSearch(ctx.user.id)) return error("Too many searches. Wait a moment and try again.", 429);

  const q = cleanQuery(stripControlChars(request.nextUrl.searchParams.get("q") ?? ""));
  if (q.length < 2) return NextResponse.json({ groups: [] } satisfies QuickSearchResponse, { headers });
  try {
    const groups = await searchQuick(ctx, q);
    return NextResponse.json({ groups: groups.map((g) => ({ ...g, label: MODULE_LABELS[g.module] })) } satisfies QuickSearchResponse, { headers });
  } catch (e) {
    console.error("[search] quick search failed", e);
    return error("Search is unavailable right now.", 500);
  }
}
