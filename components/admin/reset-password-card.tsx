"use client";

import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useFormStatus } from "react-dom";

import { resetUserPasswordAction } from "@/app/actions/admin";
import { Button } from "@/components/ui/button";
import { DEFAULT_PASSWORD } from "@/lib/auth/default-password";

/**
 * Admin → Users → user → Reset Password to 123. Two steps (button, then
 * confirm) so a stray click never signs someone out. The result is shown by
 * the page banner (?success=password-reset or ?error=...).
 */
export function ResetPasswordCard({ profileId, fullName }: { profileId: string; fullName: string }) {
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-[#4B5563]">
          Sets the password to <span className="font-mono font-semibold">{DEFAULT_PASSWORD}</span>, signs the user out
          on every device and clears a lockout. The user must choose a new password right after signing in.
        </p>
        <Button
          type="button"
          variant="secondary"
          onClick={() => setConfirming(true)}
          className="gap-2 border-orange-300 text-orange-700 hover:bg-orange-50"
        >
          <KeyRound className="h-4 w-4" aria-hidden="true" />
          Reset Password to {DEFAULT_PASSWORD}
        </Button>
      </div>
    );
  }

  return (
    <form action={resetUserPasswordAction} className="space-y-3 rounded-md border border-orange-200 bg-orange-50 p-3">
      <input type="hidden" name="profile_id" value={profileId} />
      <p className="text-sm font-semibold text-orange-900">
        Reset the password for {fullName} to <span className="font-mono">{DEFAULT_PASSWORD}</span>? Their current
        password stops working, they are signed out now, and they must choose a new password after signing in.
      </p>
      <div className="flex flex-wrap gap-2">
        <ConfirmButton />
        <Button type="button" variant="secondary" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="gap-2">
      <KeyRound className="h-4 w-4" aria-hidden="true" />
      {pending ? "Resetting..." : `Yes, reset to ${DEFAULT_PASSWORD}`}
    </Button>
  );
}
