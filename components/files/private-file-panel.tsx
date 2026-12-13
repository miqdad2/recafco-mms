import { RecordUpload } from "./record-upload";

type PrivateFilePanelProps = {
  kind: "asset" | "purchase" | "job";
  parent: string;
  typeOptions: string[];
};

export function PrivateFilePanel({ kind, parent, typeOptions }: PrivateFilePanelProps) {
  return (
    <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
      <RecordUpload kind={kind} parent={parent} categories={typeOptions} />
    </section>
  );
}
