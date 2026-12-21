"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Camera, FileImage, FileSpreadsheet, FileText, Paperclip, Trash2 } from "lucide-react";
import { getUploadLimitsAction } from "@/app/actions/files";
import { ATTACHMENT_ACCEPT, ATTACHMENT_POLICY, ATTACHMENT_TYPES_LABEL } from "@/lib/files/upload-policy";
import { selectAttachments, WIZARD_FILE_BUDGET } from "@/lib/files/attachment-selection";

export type ClosureFile = { file: File; type: string };
type Props = {
  subject?: "Job Card" | "Materials Request" | "asset" | "Purchase Request" | "receipt" | "record";
  // Replaces the default "Add photos or documents related to this …" line.
  description?: string;
  children?: ReactNode;
  disabled?: boolean;
  showCamera?: boolean;
  onPendingChange?: (pending: boolean) => void;
} & (
  | { mode: "single"; name: string; required?: boolean }
  | { mode: "wizard"; namePrefix: string; defaultCategory: string; categories?: readonly string[]; onSelectionChange?: () => void }
  | { mode: "closure"; suggestions: readonly string[]; onChange: (files: ClosureFile[]) => void; onChecking: (busy: boolean) => void }
);

const field = "focus-ring min-h-11 min-w-0 w-full rounded-md border border-gray-300 bg-white px-3 text-base";
const button = "focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-md px-5 text-base font-semibold disabled:opacity-60";

// Keep each file in its own successful form control. Existing FormData,
// server actions and the Job Card XHR see the original indexed field names.
function FileField({ name, file }: { name: string; file: File }) {
  return <input hidden type="file" name={name} ref={input => {
    if (!input || input.files?.[0] === file) return;
    const data = new DataTransfer();
    data.items.add(file);
    input.files = data.files;
  }} />;
}

export function AttachmentUploadFields(props: Props) {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);
  const busy = useRef(false);
  const [rows, setRows] = useState<(ClosureFile & { key: number })[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [perFile, setPerFile] = useState<number | null>(null);
  const single = props.mode === "single";
  const required = single && props.required;
  const count = single ? 1 : ATTACHMENT_POLICY.maxFilesPerBatch;
  const total = props.mode === "wizard" ? WIZARD_FILE_BUDGET : ATTACHMENT_POLICY.maxBatchBytes;
  const replacementRejected = single && rows.length > 0 && errors.length > 0;
  const disabled = props.disabled || checking || !perFile;

  useEffect(() => {
    let active = true;
    getUploadLimitsAction().then(({ maxFileBytes }) => {
      if (active) setPerFile(maxFileBytes);
    }).catch(() => {
      if (active) setPerFile(0);
    });
    const form = picker.current?.form;
    function reset() {
      setRows([]);
      setErrors([]);
    }
    form?.addEventListener("reset", reset);
    return () => {
      active = false;
      form?.removeEventListener("reset", reset);
    };
  }, []);

  const pendingChange = props.onPendingChange;
  useEffect(() => { pendingChange?.(checking || rows.length > 0); }, [pendingChange, checking, rows.length]);

  function update(next: typeof rows) {
    setRows(next);
    if (props.mode === "closure") props.onChange(next);
    if (props.mode === "wizard") props.onSelectionChange?.();
  }

  async function add(files: File[]) {
    if (!files.length || disabled || busy.current || !perFile) return;
    if (single && files.length > 1) {
      setErrors(["Choose one file at a time."]);
      return;
    }
    busy.current = true;
    setChecking(true);
    if (props.mode === "closure") props.onChecking(true);
    try {
      const previous = single ? [] : rows;
      const result = await selectAttachments(previous.map(r => r.file), files, { count, perFile, total });
      if (result.accepted.length) {
        update([...previous, ...result.accepted.map(file => ({ key: ++sequence.current, file, type: "" }))]);
      }
      setErrors(result.errors);
    } finally {
      busy.current = false;
      setChecking(false);
      if (props.mode === "closure") props.onChecking(false);
    }
  }

  function pick(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = "";
    void add(files);
  }

  return (
    <section aria-label="File selection" className="min-w-0 space-y-4 text-base text-gray-900">
      <header>
        <h2 className="text-lg font-bold">Attachments (Optional)</h2>
        <p className="mt-1 text-gray-700">{props.description ?? `Add photos or documents related to this ${props.subject ?? "Job Card"}.`}</p>
      </header>
      {props.children}
      <div className={`rounded-md border border-dashed px-3 py-5 text-center ${dragging ? "border-red-600 bg-red-50" : "border-gray-400 bg-gray-50"}`}
        onDragOver={e => { e.preventDefault(); if (!disabled) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); void add(Array.from(e.dataTransfer.files)); }}>
        <input type="file" className="sr-only" tabIndex={-1} aria-label="Choose attachment" data-attachment-picker
          ref={el => {
            picker.current = el;
            el?.setCustomValidity(
              checking ? "Please wait while files are checked." :
              replacementRejected ? "Choose a replacement or confirm the original file." :
              required && !rows.length ? "Choose a file before uploading." : ""
            );
          }}
          onInvalid={e => { e.preventDefault(); if (!errors.length) setErrors([e.currentTarget.validationMessage]); choose.current?.focus(); }}
          accept={ATTACHMENT_ACCEPT} multiple={!single} disabled={props.disabled} onChange={e => pick(e.currentTarget)} />
        <div className="flex flex-wrap justify-center gap-2">
          <button type="button" ref={choose} disabled={disabled} aria-describedby={errors.length ? id + " " + id + "-error" : id}
            onClick={() => picker.current?.click()} className={button + " min-h-12 bg-[#2b2b2b] text-white hover:bg-black"}>
            <Paperclip size={20} aria-hidden />Choose Files
          </button>
          {props.showCamera && <>
            <input hidden type="file" accept="image/*" capture="environment" ref={camera} onChange={e => pick(e.currentTarget)} />
            <button type="button" disabled={disabled} onClick={() => camera.current?.click()} className={button + " border border-gray-300 bg-white hover:border-gray-600"}>
              <Camera size={18} aria-hidden />Take photo
            </button>
          </>}
        </div>
        <p className="mt-2 text-gray-700">or drag files here</p>
        <p id={id} className="mt-3 text-sm leading-6 text-gray-600">{ATTACHMENT_TYPES_LABEL}</p>
      </div>
      {perFile === 0 && <p role="alert" className="text-red-700">Files are unavailable. Please refresh the page.</p>}
      <p role="status" className="font-semibold">
        {checking ? "Checking files..." : !rows.length ? "No files selected" :
          rows.length === 1 ? "1 file selected" : `${rows.length} files selected`}
      </p>
      {errors.length > 0 && <div id={id + "-error"} role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800 [overflow-wrap:anywhere]">
        {errors.map((message, i) => <p key={i}>{message}</p>)}
        {replacementRejected ? <button type="button" className={button + " mt-2 border border-red-300 bg-white"}
          onClick={() => { setErrors([]); choose.current?.focus(); }}>Keep original file</button>
          : null}
      </div>}
      {props.mode === "closure" && <datalist id={id + "-types"}>{props.suggestions.map(t => <option key={t} value={t} />)}</datalist>}
      {rows.map(({ key, file, type }, i) => {
        const Icon = file.type.startsWith("image/") ? FileImage : /\.xlsx?$/i.test(file.name) ? FileSpreadsheet : FileText;
        return <div key={key} role="group" aria-label={`File ${i + 1}: ${file.name}`} className="rounded-md border border-gray-200 bg-white px-3 py-2">
          <div className="flex items-center gap-2">
            <Icon size={22} className="hidden shrink-0 text-gray-600 sm:block" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-semibold [overflow-wrap:anywhere]">{file.name}</p>
            </div>
            <button type="button" aria-label={`Remove ${file.name}`} disabled={disabled} className="focus-ring flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md text-red-700 hover:bg-red-50"
              onClick={() => { update(rows.filter(r => r.key !== key)); setErrors([]); choose.current?.focus(); }}>
              <Trash2 size={18} aria-hidden /><span>Remove</span>
            </button>
          </div>
          {props.mode === "single" && <FileField name={props.name} file={file} />}
          {props.mode === "wizard" && <>
            <FileField name={`${props.namePrefix}_file_${i}`} file={file} />
            <details className="min-w-0">
              <summary className="focus-ring min-h-11 cursor-pointer py-2.5 text-sm font-medium text-gray-700">{props.categories ? "Category and description" : "Add a description"}</summary>
              {props.categories ? <label className="block">Category
                <select className={field} name={`${props.namePrefix}_category_${i}`} defaultValue={props.defaultCategory}>
                  {props.categories.map(c => <option key={c}>{c}</option>)}
                </select>
              </label> : <input type="hidden" name={`${props.namePrefix}_category_${i}`} value={props.defaultCategory} />}
              <label className="block">Description (optional)
                <input className={field} maxLength={500} name={`${props.namePrefix}_remarks_${i}`} />
              </label>
            </details>
          </>}
          {props.mode === "closure" && <label className="block">Attachment name / type (optional)
            <input className={field} list={id + "-types"} maxLength={80} value={type} disabled={disabled}
              onChange={e => update(rows.map(r => r.key === key ? { ...r, type: e.target.value } : r))} />
          </label>}
        </div>;
      })}
    </section>
  );
}
