import { TD, TH } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/** The internal End Client column, beside Source. Only for staff who may view sources. */
export function EndClientHead({ className = "hidden xl:table-cell" }: { className?: string }) {
  return <TH className={className}>End Client</TH>;
}

export function EndClientCell({ value, className = "hidden xl:table-cell", textClassName }: { value: string | null; className?: string; textClassName?: string }) {
  return (
    <TD className={className}>
      {value ? <span className={cn("block max-w-28 truncate whitespace-nowrap min-[87.5rem]:max-w-32 min-[110rem]:max-w-44", textClassName)} title={value}>{value}</span> : <span className="text-muted-foreground">—</span>}
    </TD>
  );
}
