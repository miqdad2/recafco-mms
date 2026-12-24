"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Users } from "lucide-react";

import { EditAssignmentForm } from "@/components/work-orders/edit-assignment-form";
import { LargeFormModal } from "@/components/ui/large-form-modal";
import type { EditAssignmentData } from "@/lib/work-orders/assignment-edit";

// Edit Job Card — Work Team & Hours tab. Not part of the main edit form:
// changing workers (and their estimated hours) uses the existing Edit
// Assignment form, and worker time uses the existing Work Time Tracking
// dialogs, each saved straight away by its own action with its own rules
// (recorded work is never removed, Manager-only controls stay Manager-only).

// involvementLabel: "Supervision Only" / "Worked — time not recorded yet" for a Supervisor, else null.
export type EditTeamMember = { name: string; role: "Supervisor" | "Technician" | "Helper/Labor"; estimatedHours: number | null; status: string; involvementLabel?: string | null };

const ROLE_LABEL: Record<EditTeamMember["role"], string> = { Supervisor: "Supervisor", Technician: "Technician", "Helper/Labor": "Helper / Labor" };

export function EditWorkTeamPanel({
  team,
  external,
  totalEstimatedHours,
  assignment,
  workTime,
}: {
  /** Already in Supervisor → Technician → Helper / Labor order. */
  team: EditTeamMember[];
  external: string | null;
  totalEstimatedHours: number | null;
  /** null when this user may not change the assignment now. */
  assignment: EditAssignmentData | null;
  /** The Job Card's Work Time Tracking panel (rendered by the page). */
  workTime: ReactNode;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);

  return (
    <div className="space-y-5">
      <section className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-[#111827]">
              <Users className="h-4 w-4 text-[#ED1C24]" aria-hidden="true" /> Work Team
            </h2>
            <p className="mt-0.5 text-sm text-[#6B7280]">Changes here are saved straight away when you press Save in the dialog.</p>
          </div>
          {assignment ? (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 text-sm font-bold text-white hover:bg-red-700"
            >
              <Pencil className="h-4 w-4" aria-hidden="true" /> Change workers &amp; estimated hours
            </button>
          ) : null}
        </div>

        {team.length === 0 && !external ? (
          <p className="mt-4 text-sm text-[#6B7280]">Nobody is assigned yet.</p>
        ) : (
          <div className="mt-4 overflow-hidden rounded-md border border-[#E5E7EB]">
            <table className="w-full text-left text-sm">
              <thead className="bg-[#F9FAFB] text-xs font-bold uppercase tracking-wide text-[#6B7280]">
                <tr>
                  <th className="px-3 py-2">Worker</th>
                  <th className="px-3 py-2">Role</th>
                  <th className="px-3 py-2 text-right">Estimated Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F3F4F6]">
                {team.map((m, i) => (
                  <tr key={`${m.role}-${m.name}-${i}`}>
                    <td className="px-3 py-2 font-semibold text-[#111827]">
                      {m.name}
                      {m.status === "finished" ? <span className="ml-1.5 text-xs font-normal text-[#6B7280]">· work finished</span> : null}
                      {m.involvementLabel ? <span className="block text-xs font-semibold text-[#4B5563]">{m.involvementLabel}</span> : null}
                    </td>
                    <td className="px-3 py-2 text-[#4B5563]">{ROLE_LABEL[m.role]}</td>
                    <td className="px-3 py-2 text-right text-[#111827]">{m.estimatedHours !== null ? `${m.estimatedHours} h` : "—"}</td>
                  </tr>
                ))}
                {external ? (
                  <tr>
                    <td className="px-3 py-2 font-semibold text-[#111827]" colSpan={3}>{external}</td>
                  </tr>
                ) : null}
              </tbody>
              {team.length ? (
                <tfoot>
                  <tr className="bg-[#F9FAFB]">
                    <td className="px-3 py-2 font-bold text-[#111827]" colSpan={2}>Total Estimated Worker Hours</td>
                    <td className="px-3 py-2 text-right font-bold text-[#111827]">{totalEstimatedHours !== null ? `${totalEstimatedHours} h` : "—"}</td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        )}
        {!assignment ? <p className="mt-3 text-xs text-[#6B7280]">The assignment cannot be changed by you at this stage.</p> : null}
      </section>

      {workTime}

      {editing && assignment ? (
        <LargeFormModal title="Change Workers" subtitle="Choose the team and each person's estimated hours." onClose={() => setEditing(false)}>
          <EditAssignmentForm
            {...assignment}
            onSaved={() => {
              setEditing(false);
              router.refresh();
            }}
          />
        </LargeFormModal>
      ) : null}
    </div>
  );
}
