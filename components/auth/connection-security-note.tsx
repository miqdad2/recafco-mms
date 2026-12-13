"use client";

import { LockKeyhole } from "lucide-react";
import { useSyncExternalStore } from "react";

const noSubscription = () => () => {};

// "SSL Encrypted" is claimed only when this page really arrived over HTTPS.
// The browser's own view of the connection decides: behind a reverse proxy
// the server cannot reliably tell. The server render never makes the claim.
export function ConnectionSecurityNote() {
  const isHttps = useSyncExternalStore(
    noSubscription,
    () => window.location.protocol === "https:",
    () => false
  );

  return (
    <p className="mt-6 flex items-center justify-center gap-2 text-xs text-[#6B7280]">
      <LockKeyhole className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        Protected access
        {isHttps ? (
          <>
            <span aria-hidden="true"> • </span>
            <span className="sr-only">, </span>
            SSL Encrypted
          </>
        ) : null}
      </span>
    </p>
  );
}
