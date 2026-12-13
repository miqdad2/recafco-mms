"use client";

import { usePendingAttachments } from "@/components/files/upload-recovery";

import { useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";

import { ClosureReviewModal } from "@/components/dashboard/closure-review-modal";

// Manager Closure Navigation and Detail Approval Flow Unit 10G.28, Task 3/4/5.
//
// Reuses ClosureReviewModal wholesale — the exact same component the Manager
// Dashboard's Closure Requests modal (components/dashboard/closure-requests-modal.tsx)
// and the Critical Workflow popup (components/notifications/critical-workflow-popup.tsx)
// already open, fetching its own worker/materials/attachments/closure-note
// detail on demand (nothing loaded until this button is actually clicked)
// and calling the same approveJobCardClosureModalAction every other entry
// point already uses. This component owns nothing but "is the modal open" —
// no second closure-review implementation, no direct approve action here.
export function ReviewApproveClosureButton({
  workOrderId,
  className,
  label = "Review & Approve Closure",
  loadErrorMessage,
}: {
  workOrderId: string;
  className: string;
  // Daily Activity's Next Action uses its own wording for both; the Job
  // Card detail page omits them and keeps the defaults.
  label?: string;
  loadErrorMessage?: string;
}) {
  const router = useRouter();
  const pending = usePendingAttachments(workOrderId);
  const [reviewing, setReviewing] = useState(false);

  return (
    <>
      <button type="button" disabled={pending} onClick={() => setReviewing(true)} className={className}>
        {label}
      </button>
      {/* Rendered into <body>: on Daily Activity the button sits inside the
          page content's stacking context, so the wide review opened UNDER the
          fixed sidebar and hid the left part of the worker time and costs. */}
      {reviewing ? createPortal(
        <ClosureReviewModal
          workOrderId={workOrderId}
          loadErrorMessage={loadErrorMessage}
          onClose={() => setReviewing(false)}
          onApproved={() => {
            // The "Job Card Closed" success toast is already dispatched
            // inside ClosureReviewModal itself — not duplicated here.
            setReviewing(false);
            router.refresh();
          }}
        />,
        document.body
      ) : null}
    </>
  );
}
