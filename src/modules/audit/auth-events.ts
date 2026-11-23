import "server-only";
import { prisma } from "@/lib/prisma";
import { allowRequest } from "@/lib/memory-rate-limit";
import { fullName } from "@/lib/format";
import { getAuthUser } from "@/modules/auth/session";
import type { AuditAction } from "@/modules/audit/catalog";
import { actorForUser, recordAuditSafely, SIGNED_OUT, type AuditActor } from "@/modules/audit/record";

// Sign-in, sign-out and password events. They happen in Supabase Auth, outside the database
// transaction, so they are recorded right after and never block the user.

export type Portal = "candidate" | "staff";
const PORTAL_NAMES: Record<Portal, string> = { candidate: "job portal", staff: "admin portal" };

const own = (actor: AuditActor) => ({ actor, module: "auth" as const, entityId: actor.id, recordRef: actor.email, recordName: actor.name });

/** Something a signed-in (or just signed-in) user did to their own session or password. */
export async function recordOwnAuthEvent(userId: string, action: AuditAction, description: string, failure?: string): Promise<void> {
  const actor = await actorForUser(userId).catch(() => null);
  if (!actor) return;
  await recordAuditSafely({ ...own(actor), action, description, ...(failure ? { status: "FAILED" as const, reason: failure } : {}) });
}

export const recordLogin = (userId: string, portal: Portal, method = "") => recordOwnAuthEvent(userId, "LOGIN", `Signed in to the ${PORTAL_NAMES[portal]}${method}`);

/** Correct credentials, but not allowed in (wrong portal, deactivated account). */
export const recordRefusedLogin = (userId: string, portal: Portal, reason: string) =>
  recordOwnAuthEvent(userId, "LOGIN", `Tried to sign in to the ${PORTAL_NAMES[portal]}`, reason);

/** Wrong password, unknown email, deactivated login: nobody was signed in, so the account is the record, not the actor. */
export async function recordFailedLogin(email: string, portal: Portal, reason: string): Promise<void> {
  const account = await prisma.user.findUnique({ where: { email }, select: { id: true, firstName: true, lastName: true } }).catch(() => null);
  // An unknown address may be someone else's, or a password typed in the wrong box: keep only a hint.
  const shown = account ? email : email.replace(/^(.)[^@]*/, "$1***");
  await recordAuditSafely({
    actor: SIGNED_OUT, module: "auth", action: "LOGIN", status: "FAILED", entityId: account?.id, recordRef: shown, recordName: account && fullName(account),
    description: `Failed sign-in to the ${PORTAL_NAMES[portal]} as ${shown}`, reason,
  });
}

/** Only for emails that have an account, so the log isn't filled by guesses. */
export async function recordPasswordResetRequest(email: string): Promise<void> {
  const account = await prisma.user.findUnique({ where: { email }, select: { id: true, firstName: true, lastName: true } }).catch(() => null);
  if (!account) return;
  await recordAuditSafely({
    actor: SIGNED_OUT, module: "auth", action: "PASSWORD_RESET_REQUEST", entityId: account.id, recordRef: email, recordName: fullName(account),
    description: `A password reset link was requested for ${email}`,
  });
}

/** Call before signing out, while the session can still be read. */
export async function recordLogout(why = ""): Promise<void> {
  const user = await getAuthUser().catch(() => null);
  // A copied cookie could otherwise be replayed to fill the log (sign-out takes effect within seconds).
  if (user && allowRequest(`audit-logout:${user.id}`, 10, 60_000)) await recordOwnAuthEvent(user.id, "LOGOUT", `Signed out${why}`);
}
