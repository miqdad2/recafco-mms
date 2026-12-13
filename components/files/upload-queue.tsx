"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { FILE_TOO_LARGE, UPLOAD_FAILED } from "@/lib/files/attachment-selection";
import { scheduleTransfer, sendAttachment, type UploadBatch, type UploadRow } from "@/lib/files/upload-client";

export const UploadOwner = createContext("");
const key = (owner: string, batch: string) => "mms-attachments:" + owner + ":" + batch;
const mounted = new Set<string>();

// Tab-scoped metadata only. Never persist file bytes or credentials.
export function rememberBatch(owner: string, batch: UploadBatch, rows?: UploadRow[]) {
  const storageKey = key(owner, batch.batch);
  try {
    if (!batch.files.length || rows?.every(r => r.state === "Uploaded" || r.state === "Skipped")) {
      sessionStorage.removeItem(storageKey);
    } else {
      sessionStorage.setItem(storageKey, JSON.stringify({ ...batch, files: rows ?? batch.files },
        (field, value) => field === "file" ? undefined : value));
    }
  } catch { /* private mode: in-memory retry still works */ }
}

export function savedBatches(owner: string): UploadBatch[] {
  try {
    return Object.keys(sessionStorage).filter(k => k.startsWith(key(owner, "")) && !mounted.has(k))
      .map(k => JSON.parse(sessionStorage.getItem(k)!) as UploadBatch);
  } catch { return []; }
}

const action = "focus-ring min-h-11 rounded-md border border-gray-300 px-3 text-sm font-semibold hover:bg-gray-50";

export function UploadQueue({ batch, onDone, doneLabel = "Done", onResolved }: {
  batch: UploadBatch;
  onDone?: () => void;
  doneLabel?: string;
  onResolved?: (ready: boolean) => void;
}) {
  const owner = useContext(UploadOwner);
  const [rows, setRows] = useState<UploadRow[]>(() => batch.files.map(item => {
    const previous = (item as UploadRow).state;
    if (previous === "Uploaded" || previous === "Skipped") return { ...item, state: previous };
    return item.file ? { ...item, state: "Waiting" } :
      { ...item, state: "Failed", error: "Choose the original file to try again." };
  }));
  const controllers = useRef(new Map<string, AbortController>());
  const uploaded = rows.filter(r => r.state === "Uploaded").length;
  const failed = rows.filter(r => r.state === "Failed").length;
  const skipped = rows.filter(r => r.state === "Skipped").length;
  const busy = rows.some(r => r.state === "Waiting" || r.state === "Uploading");
  const ready = !busy && !failed;

  function patch(id: string, update: Partial<UploadRow>) {
    setRows(prev => prev.map(row => row.id === id ? { ...row, ...update } : row));
  }

  useEffect(() => {
    const storageKey = key(owner, batch.batch);
    mounted.add(storageKey);
    const running = controllers.current;
    return () => {
      mounted.delete(storageKey);
      for (const control of running.values()) control.abort();
      running.clear();
      window.dispatchEvent(new Event("mms-upload-recovery"));
    };
  }, [owner, batch.batch]);

  useEffect(() => {
    rememberBatch(owner, batch, rows);
    onResolved?.(ready);
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    // Defer until mount is stable, including React's development remount.
    const timer = window.setTimeout(() => {
      for (const item of rows) {
        if (item.state !== "Waiting" || controllers.current.has(item.id)) continue;
        const control = new AbortController();
        controllers.current.set(item.id, control);
        scheduleTransfer(control.signal, async () => {
          patch(item.id, { state: "Uploading", error: undefined, percent: undefined });
          try {
            await sendAttachment(batch, item, control.signal, percent => patch(item.id, { percent }));
            if (!control.signal.aborted) patch(item.id, { state: "Uploaded" });
          } catch (error) {
            if (!control.signal.aborted) patch(item.id, { state: "Failed", error: error instanceof Error && error.message === FILE_TOO_LARGE ? FILE_TOO_LARGE : UPLOAD_FAILED });
          } finally {
            controllers.current.delete(item.id);
          }
        }, item.size);
      }
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("beforeunload", warn);
    };
  }, [batch, rows, owner, ready, busy, onResolved]);

  return <section aria-label="Attachment results" className="my-3 min-w-0 space-y-3 rounded-md border border-gray-200 bg-white p-4 text-base text-gray-900">
    <h3 className="font-bold [overflow-wrap:anywhere]">{batch.label}</h3>
    <p role="status">{uploaded} of {rows.length} attachments uploaded
      {failed > 0 && ` · ${failed} failed`}{skipped > 0 && ` · ${skipped} skipped`}</p>
    {busy && <p className="text-gray-700">Keep this page open.</p>}
    <ul className="max-h-72 divide-y divide-gray-200 overflow-y-auto">
      {rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
          <p className="font-semibold">{row.name}</p>
          {row.state === "Uploading" && <p>Uploading...{row.percent !== undefined && ` ${row.percent}%`}</p>}
          {row.state === "Uploaded" && <p className="font-medium text-green-800">File uploaded.</p>}
          {row.state === "Waiting" && <p>Waiting...</p>}
          {row.state === "Skipped" && <p>Skipped</p>}
          {row.state === "Uploading" && <progress className="w-full accent-red-600" aria-label={row.name} max={100} value={row.percent} />}
          {row.state === "Failed" && <p className="text-red-700">{row.error}</p>}
        </div>
        {row.state === "Uploading" && <button type="button" className={action}
          aria-label={`Cancel upload of ${row.name}`} onClick={() => {
            controllers.current.get(row.id)?.abort();
            patch(row.id, { state: "Failed", error: "Upload stopped. Retry to check if it was saved." });
          }}>Cancel</button>}
        {row.state === "Failed" && (row.file ?
          <button type="button" className={action + " bg-[#2b2b2b] text-white"} aria-label={`Retry ${row.name}`} onClick={() => patch(row.id, { state: "Waiting" })}>Retry</button> :
          <input type="file" className="focus-ring min-h-11 w-full min-w-0" aria-label={`Reselect ${row.name}`} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            if (file.name !== row.name || file.size !== row.size) patch(row.id, { error: "Choose the same file name and size." });
            else patch(row.id, { file, state: "Waiting" });
          }} />)}
        {(row.state === "Waiting" || row.state === "Failed") && <button type="button" className={action}
          aria-label={`Skip ${row.name}`} onClick={() => {
            controllers.current.get(row.id)?.abort();
            patch(row.id, { state: "Skipped" });
          }}>Skip</button>}
      </li>)}
    </ul>
    {ready && onDone && <button type="button" className={action} onClick={onDone}>{doneLabel}</button>}
  </section>;
}
