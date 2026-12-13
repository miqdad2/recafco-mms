"use client";

import { SetSelection } from "./upload-recovery";
import { useContext, useEffect, useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { detachFiles, pendingFile, uploadId, type UploadBatch } from "@/lib/files/upload-client";
import { AttachmentUploadFields } from "./attachment-upload-fields";
import { UploadQueue } from "./upload-queue";
import { Button } from "@/components/ui/button";

type Props = {
  kind: "job" | "asset" | "purchase" | "materials";
  parent: string;
  categories: readonly string[];
};

export function RecordUpload({ kind, parent, categories }: Props) {
  const router = useRouter();
  const setSelection = useContext(SetSelection);
  const pending = useCallback((active: boolean) => setSelection(active ? parent : ""), [parent, setSelection]);
  const resolved = useCallback((ready: boolean) => pending(!ready), [pending]);
  useEffect(() => () => pending(false), [pending]);
  const [batch, setBatch] = useState<UploadBatch | null>(null);
  const [error, setError] = useState("");
  if (batch) return <UploadQueue batch={batch} onResolved={resolved} onDone={() => {
    setBatch(null);
    router.refresh();
  }} doneLabel="Done and refresh" />;

  function start(form: HTMLFormElement) {
    const data = new FormData(form);
    const file = data.get("file");
    const files = kind === "purchase" ?
      file instanceof File ? [pendingFile(file, String(data.get("file_type")))] : [] :
      detachFiles(data, "attachment");
    if (!files.length) {
      setError("Choose at least one file.");
      return;
    }
    setError("");
    setBatch({ kind, parent, files, batch: uploadId(), label: "Attachments" });
  }

  return <form className="grid min-w-0 gap-3" onSubmit={event => {
    event.preventDefault();
    start(event.currentTarget);
  }}>
    {kind === "purchase" ? <AttachmentUploadFields onPendingChange={pending} mode="single" subject="Purchase Request" name="file" required>
      <label>Document type
        <select name="file_type" className="focus-ring block min-h-11 w-full rounded-md border border-gray-300 px-3 text-base sm:text-sm">
          {categories.map(option => <option key={option} value={option}>{option.replaceAll("_", " ")}</option>)}
        </select>
      </label>
      <p className="text-sm text-gray-700">A new file replaces the current document of this type.</p>
    </AttachmentUploadFields> : <AttachmentUploadFields subject={kind === "materials" ? "Materials Request" : kind === "asset" ? "asset" : "Job Card"} onPendingChange={pending} mode="wizard" namePrefix="attachment" categories={categories}
      defaultCategory={categories[0]} showCamera onSelectionChange={() => setError("")} />}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <Button type="submit">{kind === "purchase" ? "Upload document" : "Upload files"}</Button>
  </form>;
}
