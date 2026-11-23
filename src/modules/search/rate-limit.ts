import "server-only";
import { allowRequest } from "@/lib/memory-rate-limit";

/** Searches per user per minute, shared by the top bar and the results page. */
export function allowSearch(userId: string): boolean {
  return allowRequest(`admin-search:${userId}`, 120, 60_000);
}
