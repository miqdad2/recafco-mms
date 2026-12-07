import "server-only";

import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import type { LoginIdentifier } from "@/lib/auth/login-identifier";

export type LoginAccountRow = {
  user_id: string;
  profile_id: string;
  email: string;
  password_hash: string;
  locked_until: Date | null;
  failed_login_count: number;
  is_active: boolean;
};

// The Employee ID normal form, exactly as in the unique index
// profiles_employee_number_normalized_key.
const NORMALIZED_EMPLOYEE_ID = Prisma.sql`upper(regexp_replace(btrim(p.employee_number), '\\s+', '', 'g'))`;

/**
 * Login accounts the sign-in field could mean (at most 2; more than one is
 * ambiguous and the caller refuses it). An email matches its account only; a
 * value without "@" matches an email short name or an Employee ID, and when
 * both point at the same account it is one match.
 */
export async function findLoginAccounts(identifier: LoginIdentifier, db: Pick<typeof prisma, "$queryRaw"> = prisma): Promise<LoginAccountRow[]> {
  const match =
    identifier.kind === "email"
      ? Prisma.sql`lower(au.email) = ${identifier.email}`
      : Prisma.sql`(split_part(lower(au.email), '@', 1) = ${identifier.shortName}
          or (${identifier.employeeId} <> '' and coalesce(btrim(p.employee_number), '') <> '' and ${NORMALIZED_EMPLOYEE_ID} = ${identifier.employeeId}))`;
  return db.$queryRaw<LoginAccountRow[]>`
    select
      au.id        as user_id,
      au.profile_id,
      au.email,
      au.password_hash,
      au.locked_until,
      au.failed_login_count,
      p.is_active
    from public.auth_users au
    join public.profiles p on p.id = au.profile_id
    where ${match}
      and au.deleted_at is null
      and p.deleted_at is null
    limit 2
  `;
}

/**
 * Another account whose Employee ID or email short name equals this Employee
 * ID. Used when an administrator saves one, so a sign-in can never match two
 * accounts. Null when the ID is free.
 */
export async function findEmployeeIdConflict(
  employeeId: string,
  excludeProfileId: string | null,
  db: Pick<typeof prisma, "$queryRaw"> = prisma
): Promise<"employee_id" | "short_name" | null> {
  if (!employeeId) return null;
  const rows = await db.$queryRaw<{ kind: string }[]>`
    select case when coalesce(btrim(p.employee_number), '') <> '' and ${NORMALIZED_EMPLOYEE_ID} = ${employeeId} then 'employee_id' else 'short_name' end as kind
    from public.profiles p
    left join public.auth_users au on au.profile_id = p.id and au.deleted_at is null
    where p.deleted_at is null
      and (${excludeProfileId}::uuid is null or p.id <> ${excludeProfileId}::uuid)
      and (
        (coalesce(btrim(p.employee_number), '') <> '' and ${NORMALIZED_EMPLOYEE_ID} = ${employeeId})
        or (au.id is not null and split_part(lower(au.email), '@', 1) = ${employeeId.toLowerCase()})
      )
    order by 1
    limit 1
  `;
  return (rows[0]?.kind as "employee_id" | "short_name" | undefined) ?? null;
}

/**
 * Conflicts for a login email being saved for a profile (excludeProfileId =
 * that profile; null when creating):
 *  - "email": another account already has this email (any case);
 *  - "employee_id": its short name (part before "@") equals another profile's
 *    Employee ID, which would make Employee ID sign-in ambiguous.
 * A short name shared with another account's short name is allowed: that
 * short name simply stops working and the full email still signs in.
 */
export async function findLoginEmailConflict(
  email: string,
  excludeProfileId: string | null,
  db: Pick<typeof prisma, "$queryRaw"> = prisma
): Promise<"email" | "employee_id" | null> {
  const shortName = email.toLowerCase().split("@")[0];
  const rows = await db.$queryRaw<{ kind: string }[]>`
    select 'email' as kind
      from public.auth_users au
     where lower(au.email) = ${email.toLowerCase()}
       and (${excludeProfileId}::uuid is null or au.profile_id <> ${excludeProfileId}::uuid)
    union all
    select 'employee_id'
      from public.profiles p
     where p.deleted_at is null
       and (${excludeProfileId}::uuid is null or p.id <> ${excludeProfileId}::uuid)
       and coalesce(btrim(p.employee_number), '') <> ''
       and lower(${NORMALIZED_EMPLOYEE_ID}) = ${shortName}
    limit 1
  `;
  return (rows[0]?.kind as "email" | "employee_id" | undefined) ?? null;
}

/**
 * A write refused by the Employee ID unique index (two administrators saving
 * the same ID at the same moment). Prisma reports the index by name or by its
 * expression; both contain "employee_number".
 */
export function isEmployeeIdUniqueViolation(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  const meta = typeof error === "object" && error !== null && "meta" in error ? JSON.stringify((error as { meta: unknown }).meta) : "";
  const msg = (error instanceof Error ? error.message : String(error)) + " " + meta;
  const unique = code === "P2002" || /P2002|unique constraint|duplicate key|23505/i.test(msg);
  return unique && msg.includes("employee_number");
}
