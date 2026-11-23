"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@supabase/supabase-js";
import { runAction } from "@/lib/action";
import { AppError, fail, ok, validationFailure, type ActionResult } from "@/lib/action-result";
import { serverEnv } from "@/lib/env";
import { fullName } from "@/lib/format";
import { prisma } from "@/lib/prisma";
import { reserveSubjectAttempt } from "@/lib/rate-limit";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { requireStaffForAction } from "@/modules/access-control/context";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { recordAudit, recordAuditSafely, staffActor } from "@/modules/audit/record";
import {
  changePasswordSchema,
  profileDetailsSchema,
  type ChangePasswordFormValues,
  type ProfileDetailsFormValues,
} from "@/modules/profile/schemas";

/** Updates the signed-in staff member's own first and last name (nothing else). */
export async function updateProfileAction(values: ProfileDetailsFormValues): Promise<ActionResult> {
  return runAction(async () => {
    const ctx = await requireStaffForAction();
    const parsed = profileDetailsSchema.safeParse(values);
    if (!parsed.success) return validationFailure(parsed.error);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${ctx.user.id}::uuid FOR UPDATE`;
      const before = await tx.user.findUniqueOrThrow({ where: { id: ctx.user.id }, select: { firstName: true, lastName: true } });
      const user = await tx.user.update({
        where: { id: ctx.user.id },
        data: { firstName: parsed.data.firstName, lastName: parsed.data.lastName },
      });
      const changes = auditChanges({ "First name": before.firstName, "Last name": before.lastName }, { "First name": user.firstName, "Last name": user.lastName });
      if (changes.length) {
        await recordAudit(tx, {
          actor: staffActor(ctx), module: "users", action: "UPDATE", entityId: user.id, recordRef: user.email, recordName: fullName(user),
          description: `Updated their own ${changedFields(changes)}`, changes,
        });
      }
    });
    // The name shows in the sidebar on every admin page.
    revalidatePath("/admin", "layout");
    return ok(undefined, "Profile updated.");
  }, { by: "staff", module: "users", action: "UPDATE", attempt: "update their own profile" });
}

/**
 * Checks a password with a throwaway, cookie-less client, so the user's own session (cookies)
 * is never replaced. The extra session it creates is signed out straight away.
 */
async function isCurrentPassword(userId: string, email: string, password: string): Promise<boolean> {
  const verifier = createClient(serverEnv.supabaseUrl, serverEnv.supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await verifier.auth.signInWithPassword({ email, password });
  if (error || !data.user) return false;
  await verifier.auth.signOut({ scope: "local" }).catch(() => undefined);
  return data.user.id === userId;
}

/** Changes the signed-in staff member's own password after confirming the current one. */
export async function changePasswordAction(values: ChangePasswordFormValues): Promise<ActionResult> {
  return runAction(async () => {
    const ctx = await requireStaffForAction();
    const parsed = changePasswordSchema.safeParse(values);
    if (!parsed.success) return validationFailure(parsed.error);

    const entry = {
      actor: staffActor(ctx), module: "auth" as const, action: "PASSWORD_CHANGE" as const, entityId: ctx.user.id, recordRef: ctx.user.email, recordName: fullName(ctx.user),
    };
    // Same limits as sign-in (10 wrong passwords per 15 minutes), counted per account. Only
    // failed checks count: the attempt is given back once the current password is confirmed.
    const refundAttempt = await reserveSubjectAttempt("login", `password-change:${ctx.user.id}`);
    if (!(await isCurrentPassword(ctx.user.id, ctx.user.email, parsed.data.currentPassword))) {
      await recordAuditSafely({ ...entry, status: "FAILED", description: "Tried to change their own password", reason: "Your current password is incorrect." });
      return fail("Your current password is incorrect.", { currentPassword: ["Your current password is incorrect."] });
    }
    await refundAttempt();

    const { error } = await supabaseAdmin().auth.admin.updateUserById(ctx.user.id, { password: parsed.data.password });
    if (error) {
      if (error.code === "weak_password") throw new AppError("The new password is too weak. Use a longer password with letters and numbers.");
      if (error.code === "same_password") throw new AppError("Choose a password different from your current one.");
      console.error("[profile] password change failed", error.code, error.message);
      throw new AppError("Could not change your password. Please try again.");
    }
    await recordAuditSafely({ ...entry, description: "Changed their own password" });
    // Supabase ends every session of the account when its password is changed this way. Other
    // devices stay signed out; this one carries on with a new session.
    const { error: signInError } = await (await createSupabaseServerClient()).auth.signInWithPassword({ email: ctx.user.email, password: parsed.data.password });
    if (signInError) console.error("[profile] could not renew the session after a password change", signInError.code);
    return ok(undefined, "Password changed. Use the new password the next time you sign in.");
  }, { by: "staff", module: "auth", action: "PASSWORD_CHANGE", attempt: "change their own password" });
}
