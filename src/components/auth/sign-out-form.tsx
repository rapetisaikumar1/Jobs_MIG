"use client";

import { logoutAction } from "@/modules/auth/actions";

/**
 * Sign-out form. A client component with an unbound action on purpose: an action bound to
 * arguments in a Server Component reaches the browser as a late row of the page's data, and
 * hydration of every page with a sign-out button then failed now and then (React error #418).
 */
export function SignOutForm({ portal, children }: { portal: "candidate" | "staff"; children: React.ReactNode }) {
  return (
    <form action={logoutAction}>
      <input type="hidden" name="portal" value={portal} />
      {children}
    </form>
  );
}
