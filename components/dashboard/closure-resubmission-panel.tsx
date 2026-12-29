import type { ClosureResubmission } from "@/lib/backend/work-orders/closure-changes";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";

// Closure Review of a corrected Job Card: what the Manager asked for, and
// what changed since the submission they returned.

const AREAS = ["Materials", "Request", "Job details", "Workers and time", "Attachments"] as const;

export function ClosureResubmissionPanel({ resubmission }: { resubmission: ClosureResubmission }) {
  const { returnRemarks, returnedByName, returnedAt, previousRequestedAt, changes } = resubmission;
  return (
    <section aria-labelledby="resubmission-heading" className="rounded-md border border-blue-300 bg-blue-50 p-4">
      <h3 id="resubmission-heading" className="text-base font-black text-[#1E3A8A]">Submitted again after correction</h3>
      <div className="mt-2 rounded-md border border-amber-200 bg-white p-3 text-sm">
        <p className="font-bold text-[#92400E]">Previous return remarks</p>
        <p className="mt-0.5 whitespace-pre-line break-words text-[#111827]">{returnRemarks || "No remarks were written."}</p>
        <p className="mt-0.5 text-xs text-[#4B5563]">Returned by {returnedByName ?? "Manager"} · {formatKuwaitDateTime(returnedAt)}</p>
      </div>
      <p className="mt-3 text-sm font-bold text-[#111827]">
        Changed since the last submission{previousRequestedAt ? ` (${formatKuwaitDateTime(previousRequestedAt)})` : ""}
      </p>
      {changes.length === 0 ? (
        <p className="mt-1 text-sm font-semibold text-[#92400E]">No changes were saved since the last submission.</p>
      ) : (
        <div className="mt-1 space-y-2">
          {AREAS.map((area) => {
            const rows = changes.filter((c) => c.area === area);
            return rows.length ? (
              <div key={area}>
                <p className="text-xs font-bold text-[#4B5563]">{area}</p>
                <ul className="list-disc space-y-0.5 pl-5 text-sm text-[#111827]">
                  {rows.map((c, i) => (
                    <li key={i} className="break-words">
                      {c.text} <span className="text-xs text-[#6B7280]">— {c.byName ?? "Unknown"}, {formatKuwaitDateTime(c.at)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null;
          })}
        </div>
      )}
    </section>
  );
}
