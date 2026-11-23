"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/shared/empty-state";

export default function SearchError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  return (
    <EmptyState
      icon={<SearchX />}
      title="Search is unavailable right now"
      description="Something went wrong while searching. Nothing was changed."
      // refresh() re-runs the search on the server; reset() then shows its result.
      action={<Button variant="outline" loading={pending} onClick={() => startTransition(() => { router.refresh(); reset(); })}>Try again</Button>}
    />
  );
}
