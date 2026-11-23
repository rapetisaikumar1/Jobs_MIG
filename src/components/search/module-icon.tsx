import { Briefcase, Building2, ClipboardList, FileText, FolderOpen, ShieldCheck, UserCog, Users } from "lucide-react";
import type { SearchModule } from "@/modules/search/filters";

const ICONS = {
  jobs: Briefcase,
  candidates: Users,
  applications: ClipboardList,
  "case-files": FolderOpen,
  documents: FileText,
  sources: Building2,
  users: UserCog,
  roles: ShieldCheck,
} satisfies Record<SearchModule, unknown>;

export function ModuleIcon({ module, className }: { module: SearchModule; className?: string }) {
  const Icon = ICONS[module];
  return <Icon className={className} aria-hidden />;
}
