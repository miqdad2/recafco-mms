"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { PackageCheck } from "lucide-react";

import { ProcessMaterialsModal } from "@/components/work-orders/daily-activity-materials-modal";

/** Opens the existing Process Materials popup (same as Daily Activity) from the Job Card. */
export function ProcessMaterialsButton({ workOrderId, className }: { workOrderId: string; className: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={className}>
        <PackageCheck className="h-4 w-4" aria-hidden="true" /> Process Materials
      </button>
      {open
        ? createPortal(
            <ProcessMaterialsModal
              workOrderId={workOrderId}
              onClose={() => {
                setOpen(false);
                router.refresh();
              }}
            />,
            document.body
          )
        : null}
    </>
  );
}
