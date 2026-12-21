"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { findAttachmentParent } from "@/app/actions/files";
import type { UploadBatch } from "@/lib/files/upload-client";
import { rememberBatch, savedBatches, UploadOwner, UploadQueue } from "./upload-queue";

function recordUrl({ parent, kind }: UploadBatch) {
  if (kind === "purchase") return "/purchase/requests/" + parent;
  if (kind === "asset") return "/assets/" + parent + "?tab=documents";
  if (kind === "contract" || kind === "new-contract") return "/assets/service-contracts?view=" + parent;
  if (kind === "materials" || kind === "new-materials") return "/store/parts-requests/" + parent;
  return "/maintenance/work-orders/" + parent + "?tab=attachments";
}

// A local selection has no server-side representation. Guard only actions
// for the corresponding record in this tab, including interrupted transfers.
const PendingParents = createContext<readonly string[]>([]);
export const SetSelection = createContext<(parent: string) => void>(() => {});

export function usePendingAttachments(parent: string) {
  return useContext(PendingParents).includes(parent);
}

export function AttachmentDecision({ parent, children }: { parent: string; children: ReactNode }) {
  const blocked = usePendingAttachments(parent);
  return <fieldset disabled={blocked} className="min-w-0 space-y-3">
    {blocked && <p role="status" className="text-sm font-semibold text-amber-900">Finish, remove or skip the selected files before continuing.</p>}
    {children}
  </fieldset>;
}

export function UploadRecovery({ owner, children }: { owner: string; children: ReactNode }) {
  const [selection, setSelection] = useState("");
  const [saved, setSaved] = useState<UploadBatch[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    async function recover() {
      const batches = savedBatches(owner);
      for (const batch of batches) {
        if (!batch.parent) {
          const result = await findAttachmentParent(batch.kind, batch.batch).catch(() => null);
          if (result) Object.assign(batch, result);
        }
      }
      if (live) setSaved(batches);
    }
    void recover();
    window.addEventListener("mms-upload-recovery", recover);
    return () => { live = false; window.removeEventListener("mms-upload-recovery", recover); };
  }, [owner]);
  const batch = saved[0];
  function dismiss() {
    rememberBatch(owner, { ...batch, files: [] });
    setSaved(saved.slice(1));
    setOpen(false);
  }
  return <UploadOwner.Provider value={owner}>
    {batch && <aside aria-label="Interrupted attachments" className="fixed inset-x-3 bottom-3 z-[100] mx-auto max-h-[85dvh] max-w-xl overflow-auto rounded-md border border-gray-300 bg-white p-4 text-sm shadow-xl">
      <p className="font-bold">{batch.parent ? batch.label : "Save not confirmed. Check your records before creating another."}</p>
      <p>Some files may be missing. Choose the original files to try again.</p>
      <div className="flex flex-wrap gap-3">
        {batch.parent && <>
          <a className="focus-ring inline-flex min-h-11 items-center font-semibold underline" href={recordUrl(batch)}>Open record</a>
          {!open && <button type="button" className="focus-ring min-h-11 font-bold text-red-700" onClick={() => setOpen(true)}>Recover files</button>}
        </>}
        {!batch.parent && <button type="button" className="focus-ring min-h-11 font-bold"
          onClick={() => window.dispatchEvent(new Event("mms-upload-recovery"))}>Check save again</button>}
        {!open && <button type="button" className="focus-ring min-h-11" onClick={dismiss}>Dismiss recovery</button>}
      </div>
      {open && batch.parent && <UploadQueue key={batch.batch} batch={batch} onDone={dismiss} />}
    </aside>}
    <SetSelection.Provider value={setSelection}>
      <PendingParents.Provider value={[selection, ...saved.map(item => item.parent)]}>{children}</PendingParents.Provider>
    </SetSelection.Provider>
  </UploadOwner.Provider>;
}
