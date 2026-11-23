import { EMPLOYMENT_TYPE_LABELS, WORK_ARRANGEMENT_LABELS } from "@/config/options";
import { cutText } from "@/lib/utils";
import { cleanList } from "@/lib/format";
import { param, paramList, type SearchParams } from "@/lib/pagination";
import type { PublicJobFilters } from "@/modules/jobs/queries";

export function parsePublicJobFilters(params: SearchParams): PublicJobFilters {
  const country = param(params, "country");
  const wa = param(params, "workArrangement");
  const et = param(params, "employmentType");
  return {
    q: cutText(param(params, "q") ?? "", 100) || undefined,
    location: cutText(param(params, "location") ?? "", 100) || undefined,
    country: country === "US" || country === "CA" ? country : undefined,
    workArrangement: wa && Object.hasOwn(WORK_ARRANGEMENT_LABELS, wa) ? (wa as PublicJobFilters["workArrangement"]) : undefined,
    employmentType: et && Object.hasOwn(EMPLOYMENT_TYPE_LABELS, et) ? (et as PublicJobFilters["employmentType"]) : undefined,
    skills: cleanList(paramList(params, "skills")).slice(0, 10),
  };
}
