"use server";

import { redirect } from "next/navigation";
import { z } from "zod";

import { createSession, revokeCurrentSession, getSessionToken, hashSessionToken } from "@/lib/auth/session";
import { getCurrentUserContext, requireUser } from "@/lib/auth/context";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { writeAuditLog } from "@/lib/audit/log";
import { prisma } from "@/lib/db/prisma";
import { parseLoginIdentifier } from "@/lib/auth/login-identifier";
import { findLoginAccounts } from "@/lib/auth/login-lookup";
import { newPasswordProblem } from "@/lib/auth/password-policy";
import { checkLoginAccountRateLimit, checkLoginEmailRateLimit, resetLoginAccountRateLimit, resetLoginEmailRateLimit } from "@/lib/security/rate-limit";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";

// How many wrong passwords before the account is locked.
const LOCKOUT_THRESHOLD = 5;
// How long to lock the account (15 minutes).
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

const loginSchema = z.object({
  email: z.string().min(1),
  password: z.string().min(1),
  next: z.string().optional()
});

function safeNext(value: string | undefined) {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/dashboard";
  return value;
}

async function writeLoginAttemptAudit(input: { profileId?: string | null; email: string; reason: string; summary: string }) {
  await writeAuditLog({
    actorId: input.profileId ?? null,
    action: "auth.login_failed",
    entityType: input.profileId ? "profile" : "auth",
    entityId: input.profileId ?? null,
    summary: input.summary,
    metadata: { email: input.email, reason: input.reason }
  });
}

export async function signInAction(formData: FormData) {
  const parsed = loginSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
    next: formData.get("next") || "/dashboard"
  });

  if (!parsed.success) {
    redirect("/login?error=invalid-input");
  }

  // One field: a full email, the part of an email before "@" (short name),
  // or an Employee ID (profiles.employee_number). Without "@" it may be a
  // short name or an Employee ID; it must point at exactly ONE account, and
  // nothing is guessed when two different accounts match.
  const identifier = parseLoginIdentifier(parsed.data.email);
  if (!identifier) redirect("/login?error=invalid-input");
  const typed = identifier.kind === "email" ? identifier.email : parsed.data.email.trim();

  // ── Identifier-level rate limit (defense-in-depth alongside middleware IP limit) ──
  const emailLimit = checkLoginEmailRateLimit(identifier.rateKey);
  if (!emailLimit.allowed) {
    redirect(`/login?error=rate-limited`);
  }

  const users = await findLoginAccounts(identifier);
  const user = users.length === 1 ? users[0] : undefined;

  // Every failure below shows the same message: whether the account exists,
  // is locked or is inactive is only in the audit log.
  if (!user) {
    await writeLoginAttemptAudit({
      email: typed,
      reason: users.length > 1 ? "ambiguous_identifier" : "unknown_identifier",
      summary: users.length > 1
        ? "Failed login: the sign-in name matches more than one account"
        : "Failed login attempt for an unknown email or Employee ID"
    });
    redirect("/login?error=invalid-credentials");
  }

  // ── Account-level rate limit: attempts that switch between email, short
  // name and Employee ID all count against the one account.
  if (!checkLoginAccountRateLimit(user.user_id).allowed) {
    await writeLoginAttemptAudit({
      profileId: user.profile_id,
      email: user.email,
      reason: "account_rate_limited",
      summary: "Blocked login attempt: too many attempts for this account"
    });
    redirect("/login?error=invalid-credentials");
  }

  // ── Account lockout check ─────────────────────────────────────────────────
  if (user.locked_until && user.locked_until > new Date()) {
    await writeLoginAttemptAudit({
      profileId: user.profile_id,
      email: user.email,
      reason: "locked",
      summary: "Blocked login attempt for a temporarily locked account"
    });
    redirect("/login?error=invalid-credentials");
  }

  // ── Password verification ─────────────────────────────────────────────────
  const passwordValid = await verifyPassword(parsed.data.password, user.password_hash);
  if (!passwordValid) {
    const newCount = user.failed_login_count + 1;
    const shouldLock = newCount >= LOCKOUT_THRESHOLD;
    const lockedUntil = shouldLock ? new Date(Date.now() + LOCKOUT_DURATION_MS) : null;

    await prisma.auth_users.update({
      where: { id: user.user_id },
      data: {
        failed_login_count: newCount,
        last_failed_login_at: new Date(),
        ...(shouldLock ? { locked_until: lockedUntil } : {})
      }
    });

    if (shouldLock) {
      // Audit the lockout event separately so it is searchable in the log.
      await writeAuditLog({
        actorId: user.profile_id,
        action: "auth.account_locked",
        entityType: "profile",
        entityId: user.profile_id,
        summary: `Account locked for 15 minutes after ${newCount} consecutive failed login attempts`,
        metadata: { email: user.email, failed_attempts: newCount, locked_until: lockedUntil?.toISOString() }
      });
      await emitRealtimeEvent({
        eventType: REALTIME_EVENTS.USER_ACCOUNT_LOCKED,
        entityType: "profile",
        entityId: user.profile_id
      });
    }

    await emitRealtimeEvent({
      eventType: REALTIME_EVENTS.USER_LOGIN_FAILED,
      entityType: "profile",
      entityId: user.profile_id
    });

    await writeLoginAttemptAudit({
      profileId: user.profile_id,
      email: user.email,
      reason: "invalid_password",
      summary: shouldLock
        ? `Failed login — account now locked (${newCount}/${LOCKOUT_THRESHOLD} attempts)`
        : `Failed login attempt ${newCount}/${LOCKOUT_THRESHOLD} before lockout`
    });

    redirect("/login?error=invalid-credentials");
  }

  // ── Inactive profile check ────────────────────────────────────────────────
  if (!user.is_active) {
    await writeLoginAttemptAudit({
      profileId: user.profile_id,
      email: user.email,
      reason: "inactive_profile",
      summary: "Blocked login attempt for an inactive profile"
    });
    redirect("/login?error=invalid-credentials");
  }

  // ── Successful login — reset counters and create session ─────────────────
  const loginTime = new Date();
  await prisma.auth_users.update({
    where: { id: user.user_id },
    data: {
      failed_login_count: 0,
      locked_until: null, // always clear on success in case an admin had set it
      last_login_at: loginTime,
      last_active_at: loginTime,
      login_count: { increment: 1 }
    }
  });

  // Reset the email rate-limit bucket so a legitimate user isn't penalised
  // for previous failed attempts in the same window.
  resetLoginEmailRateLimit(identifier.rateKey);
  resetLoginAccountRateLimit(user.user_id);

  await createSession({ userId: user.user_id, profileId: user.profile_id });
  await writeAuditLog({
    actorId: user.profile_id,
    action: "login",
    entityType: "profile",
    entityId: user.profile_id,
    summary: "User signed in with local authentication",
    metadata: { email: user.email, signed_in_with: identifier.kind === "email" ? "email" : "short name or Employee ID" }
  });
  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.USER_LOGIN_SUCCESS,
    entityType: "profile",
    entityId: user.profile_id,
    actorProfileId: user.profile_id
  });

  redirect(safeNext(parsed.data.next));
}

export async function signOutAction() {
  const context = await getCurrentUserContext();
  if (context) {
    await writeAuditLog({
      actorId: context.userId,
      action: "logout",
      entityType: "profile",
      entityId: context.userId,
      summary: "User signed out",
      metadata: { email: context.email }
    });
    await emitRealtimeEvent({
      eventType: REALTIME_EVENTS.USER_LOGOUT,
      entityType: "profile",
      entityId: context.userId,
      actorProfileId: context.userId
    });
  }
  await revokeCurrentSession();
  redirect("/login");
}

export async function forgotPasswordAction(formData: FormData) {
  const email = z.string().email().safeParse(formData.get("email"));

  if (!email.success) {
    redirect("/forgot-password?error=invalid-email");
  }

  await writeAuditLog({
    actorId: null,
    action: "auth.password_reset_requested",
    entityType: "auth",
    summary: "Password reset request submitted",
    metadata: { email: email.data.toLowerCase() }
  });

  redirect("/forgot-password?sent=1");
}

export async function resetPasswordAction() {
  await writeAuditLog({
    actorId: null,
    action: "auth.password_reset_blocked",
    entityType: "auth",
    summary: "Password reset flow redirected to admin-managed reset"
  });
  redirect("/login?error=reset-admin-managed");
}

const changePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(1).max(128),
  confirm_new_password: z.string().min(1)
});

export async function changePasswordAction(formData: FormData) {
  const context = await requireUser({ skipPasswordChangeCheck: true });

  const parsed = changePasswordSchema.safeParse({
    current_password: formData.get("current_password"),
    new_password: formData.get("new_password"),
    confirm_new_password: formData.get("confirm_new_password")
  });

  if (!parsed.success) {
    redirect("/change-password?error=invalid-input");
  }

  if (parsed.data.new_password !== parsed.data.confirm_new_password) {
    redirect("/change-password?error=passwords-mismatch");
  }

  const authRows = await prisma.$queryRaw<{ id: string; password_hash: string; email: string; employee_number: string | null }[]>`
    select au.id, au.password_hash, au.email, p.employee_number
      from public.auth_users au
      join public.profiles p on p.id = au.profile_id
     where au.profile_id = ${context.userId}::uuid
     limit 1
  `;
  const authUser = authRows[0];
  if (!authUser) {
    redirect("/change-password?error=no-account");
  }

  // Guessing the current password from a signed-in session counts against
  // the same per-account limit as sign-in.
  if (!checkLoginAccountRateLimit(authUser.id).allowed) {
    redirect("/change-password?error=rate-limited");
  }

  const currentValid = await verifyPassword(parsed.data.current_password, authUser.password_hash);
  if (!currentValid) {
    redirect("/change-password?error=wrong-current-password");
  }

  // The rule first, so "123" gets the clearer "cannot keep the default
  // password" message rather than "same as current".
  if (newPasswordProblem(parsed.data.new_password, [authUser.email, authUser.employee_number])) {
    redirect("/change-password?error=weak-password");
  }

  if (parsed.data.new_password === parsed.data.current_password) {
    redirect("/change-password?error=same-as-current");
  }

  const newHash = await hashPassword(parsed.data.new_password);

  await prisma.auth_users.update({
    where: { id: authUser.id },
    data: {
      password_hash: newHash,
      must_reset_password: false,
      password_changed_at: new Date(),
      temporary_password_set_at: null,
      updated_at: new Date()
    }
  });
  resetLoginAccountRateLimit(authUser.id);

  // Revoke other active sessions — keep only the current one.
  const token = await getSessionToken();
  if (token) {
    const tokenHash = hashSessionToken(token);
    await prisma.auth_sessions.updateMany({
      where: {
        profile_id: context.userId,
        revoked_at: null,
        NOT: { session_token_hash: tokenHash }
      },
      data: { revoked_at: new Date() }
    });
  }

  await writeAuditLog({
    actorId: context.userId,
    action: "auth.password_changed",
    entityType: "profile",
    entityId: context.userId,
    summary: "User changed their own password",
    metadata: { forced: context.mustResetPassword }
  });

  redirect("/dashboard");
}
