"use client";

import { AlertTriangle, CheckCircle2, Pencil, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { startTransition, useActionState, useEffect, useState } from "react";

import { updateUserIdentityAction } from "@/app/actions/admin";
import { Button } from "@/components/ui/button";
import type { EditIdentityState } from "@/lib/users/credential-state";

type Row = { label: string; value: string };

/**
 * "Profile details" with an Edit Profile action for Full Name, Email Address
 * and Employee ID. Email and Employee ID are sign-in names; the server checks
 * both against every other account so sign-in never becomes ambiguous.
 */
export function EditProfileCard({
  profileId,
  fullName,
  email,
  employeeNumber,
  extraRows,
  canEdit,
  cannotEditReason
}: {
  profileId: string;
  fullName: string;
  email: string | null;
  employeeNumber: string | null;
  extraRows: Row[];
  canEdit: boolean;
  cannotEditReason?: string;
}) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<EditIdentityState, FormData>(updateUserIdentityAction, { status: "idle" });
  const savedAt = state.status === "saved" ? state.savedAt : null;
  // The save result seen when Edit was opened; undefined = not editing.
  // A newer save closes the form and shows "Profile saved." (no clock
  // comparison between server and browser).
  const [openedWithSave, setOpenedWithSave] = useState<number | null | undefined>(undefined);
  const editing = openedWithSave !== undefined && savedAt === openedWithSave;
  const showSaved = openedWithSave !== undefined && savedAt !== openedWithSave;
  const setEditing = (on: boolean) => setOpenedWithSave(on ? savedAt : undefined);

  useEffect(() => {
    if (savedAt !== null) router.refresh();
  }, [savedAt, router]);

  const fieldError = (field: "full_name" | "email" | "employee_number") =>
    state.status === "error" && state.field === field ? state.message : null;
  const generalError = state.status === "error" && !state.field ? state.message : null;
  const input = "focus-ring mt-1 w-full rounded-md border px-3 py-2 text-sm min-h-11";

  return (
    <section className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-black uppercase text-[#ED1C24]">Profile details</h2>
        {canEdit && !editing && (
          <Button type="button" variant="secondary" onClick={() => setEditing(true)} className="gap-1.5">
            <Pencil className="h-4 w-4" aria-hidden="true" />
            Edit Profile
          </Button>
        )}
      </div>

      {showSaved && !editing && (
        <p role="status" className="mb-3 flex items-center gap-2 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm font-semibold text-green-800">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Profile saved.
        </p>
      )}

      {editing ? (
        // Submitted through onSubmit, not <form action>: React resets a form
        // after an action, which would wipe what was typed when the server
        // refuses a change (duplicate Employee ID, email in use).
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            startTransition(() => formAction(data));
          }}
        >
          <input type="hidden" name="profile_id" value={profileId} />
          {generalError && (
            <p role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {generalError}
            </p>
          )}
          <Field label="Full Name" error={fieldError("full_name")}>
            <input name="full_name" defaultValue={fullName} required maxLength={120} className={`${input} ${fieldError("full_name") ? "border-red-400" : "border-[#E5E7EB]"}`} />
          </Field>
          {email !== null ? (
            <Field label="Email Address" error={fieldError("email")} hint="Used to sign in. The part before @ also works as a sign-in name.">
              <input name="email" type="text" inputMode="email" autoComplete="off" defaultValue={email} required maxLength={320} className={`${input} ${fieldError("email") ? "border-red-400" : "border-[#E5E7EB]"}`} />
            </Field>
          ) : (
            <p className="text-xs text-[#4B5563]">This profile has no login account, so it has no email.</p>
          )}
          <Field label="Employee ID" error={fieldError("employee_number")} hint="Optional. Used to sign in. Saved in capitals without spaces; hyphens are kept.">
            <input name="employee_number" autoComplete="off" defaultValue={employeeNumber ?? ""} maxLength={60} className={`${input} uppercase ${fieldError("employee_number") ? "border-red-400" : "border-[#E5E7EB]"}`} />
          </Field>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="submit" disabled={pending} className="gap-2">
              <Save className="h-4 w-4" aria-hidden="true" />
              {pending ? "Saving..." : "Save changes"}
            </Button>
            <Button type="button" variant="secondary" disabled={pending} onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <DetailRow label="Full name" value={fullName} />
          {email !== null && <DetailRow label="Email address" value={email} />}
          <DetailRow label="Employee ID" value={employeeNumber || "Not set"} />
          {extraRows.map((r) => (
            <DetailRow key={r.label} label={r.label} value={r.value} />
          ))}
          {!canEdit && cannotEditReason && <p className="mt-2 text-xs text-[#4B5563]">{cannotEditReason}</p>}
        </div>
      )}
    </section>
  );
}

function Field({ label, error, hint, children }: { label: string; error: string | null; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs font-bold uppercase text-[#4B5563]">{label}</span>
      {children}
      {error ? (
        <span role="alert" className="mt-1 block text-xs font-semibold text-red-700">{error}</span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-[#4B5563]">{hint}</span>
      ) : null}
    </label>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-[#F3F4F6] py-2 last:border-0">
      <span className="text-xs font-semibold text-[#4B5563]">{label}</span>
      <span className="break-all text-right text-xs font-black text-[#111827]">{value}</span>
    </div>
  );
}
