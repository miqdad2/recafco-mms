"use server";

import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { employeeIdProblem, loginEmailProblem, normalizeEmployeeId, normalizeLoginEmail } from "@/lib/auth/login-identifier";
import { findEmployeeIdConflict, findLoginEmailConflict, isEmployeeIdUniqueViolation } from "@/lib/auth/login-lookup";
import { DEFAULT_PASSWORD } from "@/lib/auth/default-password";
import { resetLoginAccountRateLimit } from "@/lib/security/rate-limit";
import type { EditIdentityState } from "@/lib/users/credential-state";
import { requirePermission, requireUser } from "@/lib/auth/context";
import { hashPassword } from "@/lib/auth/password";
import { writeAuditLog } from "@/lib/audit/log";
import { prisma } from "@/lib/db/prisma";
import { MAX_UPLOAD_SIZE_SETTING_MB } from "@/lib/files/upload-policy";
import { notifyByEvent } from "@/lib/notifications/service";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { ACCOUNT_TYPE_SLUGS } from "@/lib/users/account-types";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import { canManageJobCardIndirectCostSetting } from "@/lib/security/permissions";


const checkbox = z.preprocess((value) => value === "on" || value === "true", z.boolean());

// Employee ID (profiles.employee_number), also used to sign in. A changed
// value is saved in its normal form after checking it; a value submitted
// unchanged (forms re-send it on every save) is kept exactly as stored.
async function employeeIdForSave(
  raw: string | undefined,
  stored: string | null,
  profileId: string | null
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> {
  const typed = (raw ?? "").trim();
  if (!typed) return { ok: true, value: null };
  if (stored !== null && typed === stored.trim()) return { ok: true, value: stored };
  const normalized = normalizeEmployeeId(typed);
  if (employeeIdProblem(normalized)) return { ok: false, error: "invalid-employee-number" };
  const conflict = await findEmployeeIdConflict(normalized, profileId);
  if (conflict === "employee_id") return { ok: false, error: "duplicate-employee-number" };
  if (conflict === "short_name") return { ok: false, error: "employee-id-matches-login-name" };
  return { ok: true, value: normalized };
}

const departmentSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(2).max(120),
  code: z.string().trim().min(2).max(20).toUpperCase(),
  description: z.string().trim().max(500).optional(),
  manager_name: z.string().trim().max(120).optional(),
  is_active: checkbox.default(true)
});

const profileSchema = z.object({
  id: z.string().uuid(),
  full_name: z.string().trim().min(2).max(120),
  employee_number: z.string().trim().max(40).optional(),
  phone: z.string().trim().max(40).optional(),
  job_title: z.string().trim().max(120).optional(),
  department_id: z.string().uuid().optional().or(z.literal("")),
  role_id: z.string().uuid().optional().or(z.literal("")),
  is_active: checkbox.default(false),
  can_view_costs: checkbox.default(false)
});

const localUserSchema = profileSchema
  .omit({ id: true })
  .extend({
    email: z.string().trim().min(1).max(320)
  });

const settingsSchema = z.object({
  company_name: z.string().trim().min(2).max(160),
  default_currency: z.string().trim().min(3).max(3).toUpperCase(),
  work_order_number_format: z.string().trim().min(4).max(80),
  parts_request_number_format: z.string().trim().min(4).max(80),
  purchase_request_number_format: z.string().trim().min(4).max(80),
  ceo_approval_threshold: z.coerce.number().min(0).max(1000000),
  requester_confirmation_enabled: checkbox.default(false),
  finance_approval_enabled: checkbox.default(false),
  ceo_approval_enabled: checkbox.default(false),
  notification_retention_days: z.coerce.number().int().min(30).max(3650).default(180),
  notification_poll_interval_seconds: z.coerce.number().int().min(15).max(3600).default(45),
  force_critical_notifications: checkbox.default(true),
  // Never above the attachment policy ceiling (lib/files/upload-policy.ts).
  max_upload_size_mb: z.coerce.number().int().min(1).max(MAX_UPLOAD_SIZE_SETTING_MB).default(10),
  signed_url_expiry_seconds: z.coerce.number().int().min(60).max(3600).default(300)
});

export async function upsertDepartmentAction(formData: FormData) {
  const context = await requirePermission("admin.departments.manage");
  const parsed = departmentSchema.safeParse(Object.fromEntries(formData));

  if (!parsed.success) {
    redirect("/admin/departments?error=invalid-input");
  }

  const { id, ...payload } = parsed.data;
  let record: { id: string; name: string } | undefined;
  try {
    record = id
      ? await prisma.departments.update({ where: { id }, data: payload, select: { id: true, name: true } })
      : await prisma.departments.create({ data: payload, select: { id: true, name: true } });
  } catch {
    redirect("/admin/departments?error=save-failed");
  }
  if (!record) redirect("/admin/departments?error=save-failed");

  await writeAuditLog({
    actorId: context.userId,
    action: id ? "department.update" : "department.create",
    entityType: "department",
    entityId: record.id,
    summary: `${id ? "Updated" : "Created"} department ${record.name}`,
    metadata: { code: payload.code }
  });

  revalidatePath("/admin/departments");
  revalidatePath("/dashboard");
  redirect("/admin/departments?success=department-saved");
}

export async function upsertProfileAction(formData: FormData) {
  const context = await requirePermission("admin.users.manage");
  const parsed = profileSchema.safeParse(Object.fromEntries(formData));

  if (!parsed.success) {
    redirect("/admin/users?error=invalid-input");
  }

  if (parsed.data.is_active && !parsed.data.role_id) {
    redirect("/admin/users?error=active-role-required");
  }

  const storedProfile = await prisma.profiles.findUnique({ where: { id: parsed.data.id }, select: { employee_number: true } });
  const employeeId = await employeeIdForSave(parsed.data.employee_number, storedProfile?.employee_number ?? null, parsed.data.id);
  if (!employeeId.ok) redirect(`/admin/users?error=${employeeId.error}`);

  const payload = {
    ...parsed.data,
    employee_number: employeeId.value,
    phone: parsed.data.phone || null,
    job_title: parsed.data.job_title || null,
    department_id: parsed.data.department_id || null,
    role_id: parsed.data.role_id || null
  };
  const { id: profileId, ...profileData } = payload;
  let record: { id: string; full_name: string } | undefined;
  try {
    record = await prisma.profiles.upsert({
      where: { id: profileId },
      create: { id: profileId, ...profileData },
      update: profileData,
      select: { id: true, full_name: true }
    });
  } catch (error) {
    // Two admins saving the same Employee ID at once: the database index decides.
    redirect(isEmployeeIdUniqueViolation(error) ? "/admin/users?error=duplicate-employee-number" : "/admin/users?error=save-failed");
  }
  if (!record) redirect("/admin/users?error=save-failed");

  await writeAuditLog({
    actorId: context.userId,
    action: "profile.upsert",
    entityType: "profile",
    entityId: record.id,
    summary: `Saved profile ${record.full_name}`,
    metadata: { role_id: payload.role_id, department_id: payload.department_id }
  });
  await notifyByEvent({
    eventKey: "user.created",
    entityType: "profile",
    entityId: record.id,
    actorId: context.userId,
    recipientRoles: ["super_admin", "it_admin"],
    metadata: { user_name: record.full_name },
    actionUrl: "/admin/users",
    actionLabel: "Open users"
  });
  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.USER_UPDATED,
    entityType: "profile",
    entityId: record.id,
    actorProfileId: context.userId
  });

  revalidatePath("/admin/users");
  revalidatePath("/dashboard");
  redirect("/admin/users?success=saved");
}

/**
 * Creates the profile and its login account with the default password
 * (lib/auth/default-password.ts, stored as a bcrypt hash). The account must
 * choose its own password before any other page opens.
 */
export async function createLocalUserAction(formData: FormData) {
  const context = await requirePermission("admin.users.manage");

  // Resolve simplified account_type field → role_id before schema validation.
  // account_type is a real role slug from the curated ACCOUNT_TYPE_SLUGS
  // allow-list (see lib/users/account-types.ts) — validated against that
  // list rather than trusted as-is, since it comes from client form input.
  const rawData: Record<string, FormDataEntryValue> = Object.fromEntries(formData);
  if (typeof rawData.account_type === "string" && rawData.account_type) {
    const roleSlug = ACCOUNT_TYPE_SLUGS.includes(rawData.account_type)
      ? rawData.account_type
      : "maintenance_data_entry";
    const roleRow = await prisma.roles.findFirst({ where: { slug: roleSlug }, select: { id: true } }).catch(() => null);
    if (roleRow) rawData.role_id = roleRow.id;
    delete rawData.account_type;
  }

  const parsed = localUserSchema.safeParse(rawData);

  if (!parsed.success) {
    redirect("/admin/users?error=invalid-input");
  }

  if (parsed.data.is_active && !parsed.data.role_id) {
    redirect("/admin/users?error=active-role-required");
  }

  const email = normalizeLoginEmail(parsed.data.email);
  if (loginEmailProblem(email)) redirect("/admin/users?error=invalid-login-email");

  // Duplicate email (any case), or an email name equal to another profile's
  // Employee ID (would make that Employee ID sign-in ambiguous).
  const emailConflict = await findLoginEmailConflict(email, null);
  if (emailConflict === "email") redirect("/admin/users?error=duplicate-email");
  if (emailConflict === "employee_id") redirect("/admin/users?error=email-name-matches-employee-id");

  const employeeId = await employeeIdForSave(parsed.data.employee_number, null, null);
  if (!employeeId.ok) redirect(`/admin/users?error=${employeeId.error}`);

  const profileId = randomUUID();
  const issuedAt = new Date();
  const passwordHash = await hashPassword(DEFAULT_PASSWORD);

  try {
    await prisma.$transaction(async (tx) => {
      // Set audit context so DB triggers can record the acting user.
      await tx.$executeRaw`select set_config('app.current_profile_id', ${context.userId}, true)`;

      // Use Prisma model instead of raw SQL — gives typed errors and avoids
      // raw-SQL edge cases around null UUID casts and column existence.
      await tx.profiles.create({
        data: {
          id: profileId,
          full_name: parsed.data.full_name,
          employee_number: employeeId.value,
          phone: parsed.data.phone || null,
          job_title: parsed.data.job_title || null,
          department_id: parsed.data.department_id || null,
          role_id: parsed.data.role_id || null,
          is_active: parsed.data.is_active,
          can_view_costs: parsed.data.can_view_costs
        }
      });

      await tx.auth_users.create({
        data: {
          profile_id: profileId,
          email,
          password_hash: passwordHash,
          password_set_at: issuedAt,
          must_reset_password: true,
          temporary_password_set_at: issuedAt
        }
      });
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    if (process.env.NODE_ENV === "development") {
      const prismaErr = err as Record<string, unknown>;
      console.error("[createLocalUserAction] Transaction failed:", {
        code:    prismaErr?.code,
        message: msg,
        meta:    prismaErr?.meta,
        stack:   err instanceof Error ? err.stack : undefined
      });
    }

    // Detect specific Prisma / PostgreSQL error codes.
    // P2002 = unique constraint; check which constraint fired.
    if (msg.includes("P2002") || msg.includes("unique constraint") || msg.includes("duplicate key")) {
      if (msg.includes("email") || msg.includes("auth_users_email_key")) {
        redirect("/admin/users?error=duplicate-email");
      }
      if (isEmployeeIdUniqueViolation(err)) {
        redirect("/admin/users?error=duplicate-employee-number");
      }
    }

    // P2003 = foreign key constraint failed on insert
    if (msg.includes("P2003") || msg.includes("foreign key constraint")) {
      if (process.env.NODE_ENV === "development") {
        console.error("[createLocalUserAction] FK violation — check that profiles.id has no FK to auth.users. Run migration 20260609000003.");
      }
    }

    // Log the full technical error to system health so admins can diagnose.
    const { logSystemError } = await import("@/lib/errors/logging");
    await logSystemError({
      severity: "error",
      source: "admin.createLocalUserAction",
      message: msg.slice(0, 1000),
      stack: err instanceof Error ? (err.stack ?? null) : null,
      userId: context.userId,
      entityType: "profile",
      entityId: profileId,
      metadata: { email, full_name: parsed.data.full_name }
    });
    redirect("/admin/users?error=create-user-failed");
  }

  await writeAuditLog({
    actorId: context.userId,
    action: "user.create",
    entityType: "profile",
    entityId: profileId,
    summary: `Created local user ${parsed.data.full_name} (default password set)`,
    metadata: {
      email,
      employee_number: employeeId.value,
      role_id: parsed.data.role_id || null,
      department_id: parsed.data.department_id || null,
      must_reset_password: true,
      initial_password: "default"
    }
  });
  await notifyByEvent({
    eventKey: "user.created",
    entityType: "profile",
    entityId: profileId,
    actorId: context.userId,
    recipientRoles: ["super_admin", "it_admin"],
    metadata: { user_name: parsed.data.full_name },
    actionUrl: `/admin/users/${profileId}`,
    actionLabel: "View user"
  });

  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.USER_CREATED,
    entityType: "profile",
    entityId: profileId,
    actorProfileId: context.userId,
    payload: {
      full_name: parsed.data.full_name,
      role_id: parsed.data.role_id || null,
      department_id: parsed.data.department_id || null,
    },
  });

  revalidatePath("/admin/users");
  revalidatePath("/dashboard");
  redirect("/admin/users?success=user-created");
}

export async function updateSettingsAction(formData: FormData) {
  const context = await requirePermission("admin.settings.manage");
  const parsed = settingsSchema.safeParse(Object.fromEntries(formData));

  if (!parsed.success) {
    redirect("/admin/settings?error=invalid-input");
  }

  let record: { id: string; company_name: string } | undefined;
  try {
    record = await prisma.app_settings.upsert({
      where: { id: "00000000-0000-0000-0000-000000000001" },
      create: { id: "00000000-0000-0000-0000-000000000001", ...parsed.data, updated_by: context.userId },
      update: { ...parsed.data, updated_by: context.userId },
      select: { id: true, company_name: true }
    });
  } catch {
    redirect("/admin/settings?error=save-failed");
  }
  if (!record) redirect("/admin/settings?error=save-failed");

  await writeAuditLog({
    actorId: context.userId,
    action: "settings.update",
    entityType: "app_settings",
    entityId: record.id,
    summary: `Updated settings for ${record.company_name}`,
    metadata: {
      ceo_approval_threshold: parsed.data.ceo_approval_threshold,
      default_currency: parsed.data.default_currency,
      max_upload_size_mb: parsed.data.max_upload_size_mb,
      signed_url_expiry_seconds: parsed.data.signed_url_expiry_seconds
    }
  });
  await notifyByEvent({
    eventKey: "settings.changed",
    entityType: "app_settings",
    entityId: record.id,
    actorId: context.userId,
    recipientRoles: ["super_admin", "it_admin"],
    metadata: { company_name: record.company_name },
    actionUrl: "/admin/settings",
    actionLabel: "Open settings"
  });

  revalidatePath("/admin/settings");
  redirect("/admin/settings?success=settings-saved");
}

// Job Card Level Indirect Cost Correction Unit 10G.72B, Task 2 — its own
// small schema/action, separate from settingsSchema/updateSettingsAction
// above (which stays admin.settings.manage-only, Super Admin/IT Admin
// only). This one is gated by canManageJobCardIndirectCostSetting instead,
// so Maintenance Manager can also reach it, per the task's own explicit
// "Manager should be able to configure it" requirement — without
// broadening the main Settings page's own access.
const jobCardIndirectCostSettingSchema = z.object({
  job_card_indirect_cost: z.coerce.number().min(0).max(999999.999),
  job_card_indirect_cost_note: z.string().trim().max(300).optional()
});

export async function updateJobCardIndirectCostSettingAction(formData: FormData) {
  const context = await requireUser();
  if (!canManageJobCardIndirectCostSetting(context)) {
    redirect("/admin/settings/job-card-cost?error=permission-denied");
  }

  const parsed = jobCardIndirectCostSettingSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    redirect("/admin/settings/job-card-cost?error=invalid-input");
  }

  try {
    await prisma.app_settings.upsert({
      where: { id: "00000000-0000-0000-0000-000000000001" },
      create: {
        id: "00000000-0000-0000-0000-000000000001",
        job_card_indirect_cost: parsed.data.job_card_indirect_cost,
        job_card_indirect_cost_note: parsed.data.job_card_indirect_cost_note || null,
        updated_by: context.userId
      },
      update: {
        job_card_indirect_cost: parsed.data.job_card_indirect_cost,
        job_card_indirect_cost_note: parsed.data.job_card_indirect_cost_note || null,
        updated_by: context.userId
      },
      select: { id: true }
    });
  } catch {
    redirect("/admin/settings/job-card-cost?error=save-failed");
  }

  await writeAuditLog({
    actorId: context.userId,
    action: "settings.job_card_indirect_cost.update",
    entityType: "app_settings",
    entityId: "00000000-0000-0000-0000-000000000001",
    summary: `Updated Job Card Indirect Cost setting to ${parsed.data.job_card_indirect_cost.toFixed(3)} KWD`,
    metadata: { job_card_indirect_cost: parsed.data.job_card_indirect_cost }
  });

  revalidatePath("/admin/settings/job-card-cost");
  redirect("/admin/settings/job-card-cost?success=settings-saved");
}

const profileIdSchema = z.object({ profile_id: z.string().uuid() });

type TargetAccount = {
  profile_id: string;
  full_name: string;
  employee_number: string | null;
  profile_deleted: boolean;
  role_slug: string | null;
  auth_id: string | null;
  email: string | null;
};

async function loadTargetAccount(profileId: string): Promise<TargetAccount | null> {
  const rows = await prisma.$queryRaw<TargetAccount[]>`
    select p.id as profile_id, p.full_name, p.employee_number, (p.deleted_at is not null) as profile_deleted,
           r.slug as role_slug, au.id as auth_id, au.email
      from public.profiles p
      left join public.roles r on r.id = p.role_id
      left join public.auth_users au on au.profile_id = p.id and au.deleted_at is null
     where p.id = ${profileId}::uuid
     limit 1
  `;
  return rows[0] ?? null;
}

/**
 * Administrator password reset: sets the default password (stored as a bcrypt
 * hash), marks it must_reset_password (stored only, not enforced since
 * 2026-12-08), signs the account out
 * everywhere and clears a lockout. The password is never written to the
 * audit log.
 */
export async function resetUserPasswordAction(formData: FormData) {
  const context = await requirePermission("admin.users.manage");
  const parsed = profileIdSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) redirect("/admin/users?error=invalid-input");
  const profileId = parsed.data.profile_id;
  const backUrl = `/admin/users/${profileId}`;

  if (profileId === context.userId) redirect(`${backUrl}?error=cannot-reset-own-password`);

  const target = await loadTargetAccount(profileId);
  if (!target) redirect("/admin/users?error=not-found");
  if (target.profile_deleted) redirect(`${backUrl}?error=user-archived`);
  if (!target.auth_id || !target.email) redirect(`${backUrl}?error=no-login-account`);
  // Same rule as every other account action: only a System Administrator may
  // act on another System Administrator.
  if (target.role_slug === "super_admin" && context.role?.slug !== "super_admin") {
    await writeAuditLog({
      actorId: context.userId,
      action: "user.password_reset_denied",
      entityType: "profile",
      entityId: profileId,
      summary: "Refused password reset: only a System Administrator can reset a System Administrator",
      metadata: { actor_role: context.role?.slug ?? null }
    });
    redirect(`${backUrl}?error=cannot-modify-super-admin`);
  }

  const issuedAt = new Date();
  const newHash = await hashPassword(DEFAULT_PASSWORD);
  const authId = target.auth_id;

  // Password, flags and session revocation in one transaction so a failure
  // can never leave old sessions alive after the reset.
  const revoked = await withBackendTransaction(context.userId, async (tx) => {
    await tx.$executeRaw`
      update public.auth_users
         set password_hash = ${newHash},
             must_reset_password = true,
             temporary_password_set_at = ${issuedAt},
             password_changed_at = null,
             failed_login_count = 0,
             locked_until = null,
             updated_at = ${issuedAt}
       where id = ${authId}::uuid
    `;
    const result = await tx.auth_sessions.updateMany({
      where: { profile_id: profileId, revoked_at: null },
      data: { revoked_at: issuedAt }
    });
    return result.count;
  });
  resetLoginAccountRateLimit(authId);

  await writeAuditLog({
    actorId: context.userId,
    action: "user.password_reset",
    entityType: "profile",
    entityId: profileId,
    summary: "Admin reset password to the default password: sessions revoked",
    metadata: { reset_by: context.userId, method: "default_password", sessions_revoked: revoked }
  });
  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.USER_PASSWORD_RESET,
    entityType: "profile",
    entityId: profileId,
    actorProfileId: context.userId
  });

  revalidatePath(backUrl);
  revalidatePath("/admin/users");
  redirect(`${backUrl}?success=password-reset`);
}

const identitySchema = z.object({
  profile_id: z.string().uuid(),
  full_name: z.string().trim().min(2).max(120),
  email: z.string().max(320).optional(),
  employee_number: z.string().max(80).optional()
});

/**
 * Edit Profile: full name, login email and Employee ID. Email and Employee ID
 * are sign-in names, so both are checked against every other account to keep
 * sign-in unambiguous. Unchanged values are left exactly as stored.
 */
export async function updateUserIdentityAction(_prev: EditIdentityState, formData: FormData): Promise<EditIdentityState> {
  const context = await requirePermission("admin.users.manage");
  const parsed = identitySchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const nameIssue = parsed.error.issues.some((i) => i.path[0] === "full_name");
    return nameIssue
      ? { status: "error", field: "full_name", message: "Full name must be 2 to 120 characters." }
      : { status: "error", message: "Invalid request. Please try again." };
  }
  const { profile_id: profileId, full_name: fullName } = parsed.data;

  const target = await loadTargetAccount(profileId);
  if (!target || target.profile_deleted) return { status: "error", message: "This user is archived or no longer exists." };
  if (target.role_slug === "super_admin" && context.role?.slug !== "super_admin" && profileId !== context.userId) {
    return { status: "error", message: "Only a System Administrator can edit another System Administrator." };
  }

  // Email (only when the profile has a login account).
  let email = target.email;
  if (target.email !== null) {
    const typed = normalizeLoginEmail(parsed.data.email ?? "");
    if (typed !== target.email.toLowerCase()) {
      const problem = loginEmailProblem(typed);
      if (problem) return { status: "error", field: "email", message: problem };
      const conflict = await findLoginEmailConflict(typed, profileId);
      if (conflict === "email") return { status: "error", field: "email", message: "This email is already used by another account." };
      if (conflict === "employee_id") {
        return { status: "error", field: "email", message: "The part before \"@\" equals another user's Employee ID, so sign-in would be ambiguous. Use a different email." };
      }
      email = typed;
    }
  }

  const employeeId = await employeeIdForSave(parsed.data.employee_number, target.employee_number, profileId);
  if (!employeeId.ok) {
    const message =
      employeeId.error === "duplicate-employee-number" ? "Employee ID already in use."
      : employeeId.error === "employee-id-matches-login-name" ? "This Employee ID equals another user's email name, so sign-in would be ambiguous."
      : "Use letters, numbers, hyphens, dots or slashes only (no @ or spaces), up to 40 characters.";
    return { status: "error", field: "employee_number", message };
  }

  const changes: Record<string, { from: string | null; to: string | null }> = {};
  if (fullName !== target.full_name) changes.full_name = { from: target.full_name, to: fullName };
  if (email !== target.email) changes.email = { from: target.email, to: email };
  if (employeeId.value !== target.employee_number) changes.employee_number = { from: target.employee_number, to: employeeId.value };
  if (Object.keys(changes).length === 0) return { status: "saved", savedAt: Date.now() };

  try {
    await withBackendTransaction(context.userId, async (tx) => {
      await tx.profiles.update({
        where: { id: profileId },
        data: { full_name: fullName, employee_number: employeeId.value, updated_at: new Date() }
      });
      if (changes.email && target.auth_id && email) {
        await tx.auth_users.update({ where: { id: target.auth_id }, data: { email, updated_at: new Date() } });
      }
    });
  } catch (error) {
    if (isEmployeeIdUniqueViolation(error)) return { status: "error", field: "employee_number", message: "Employee ID already in use." };
    const msg = error instanceof Error ? error.message : String(error);
    if (/P2002|unique constraint|duplicate key/i.test(msg) && msg.includes("email")) {
      return { status: "error", field: "email", message: "This email is already used by another account." };
    }
    return { status: "error", message: "Could not save the changes. Please try again." };
  }

  await writeAuditLog({
    actorId: context.userId,
    action: "user.identity_updated",
    entityType: "profile",
    entityId: profileId,
    summary: `Edited profile ${fullName}: ${Object.keys(changes).join(", ").replace(/_/g, " ")}`,
    metadata: { changes }
  });
  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.USER_UPDATED,
    entityType: "profile",
    entityId: profileId,
    actorProfileId: context.userId
  });

  revalidatePath(`/admin/users/${profileId}`);
  revalidatePath("/admin/users");
  return { status: "saved", savedAt: Date.now() };
}
