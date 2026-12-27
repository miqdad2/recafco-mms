"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Lock } from "lucide-react";

import { setMaterialPriceRightAction } from "@/app/actions/material-master";
import type { MaterialPricePermissionChange, MaterialPriceSettings } from "@/lib/backend/material-prices/permissions";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { isMaterialPriceRightAvailable, MATERIAL_PRICE_RIGHTS, MATERIAL_PRICE_ROLES, type MaterialPriceRight, type MaterialPriceRole } from "@/lib/permissions/material-prices";

// Admin Settings > Material Prices (System Administrator only; the server
// checks it again on every change). Each switch is saved at once.

const ROLE_LABEL: Record<MaterialPriceRole, string> = {
  maintenance_data_entry: "Maintenance Data Entry",
  maintenance_manager: "Maintenance Manager",
};
const RIGHT_LABEL: Record<MaterialPriceRight, { title: string; help: string }> = {
  default: { title: "Edit default material prices", help: "Change the price suggested for future jobs." },
  job_card: { title: "Edit Job Card prices", help: "Enter or change prices on individual Job Cards before submission." },
  closure: { title: "Edit prices at closure", help: "Change prices during Closure Review. The right to approve closure is separate." },
  issue: { title: "Edit prices when issuing stock", help: "Type a price on a stock issue or in Process Materials. For a Job Card, Edit Job Card prices must also be on. Works only for users who may see costs." },
  request: { title: "Edit standalone request prices", help: "Enter prices on Materials Requests that are not for a Job Card." },
  receipt: { title: "Edit prices when receiving stock", help: "Enter or replace a price when receiving a standalone request. When off, the approved request price is still used. Works only for users who may see costs." },
  inventory_cost: { title: "Correct inventory unit costs", help: "Correct or add the unit cost of a past receipt or opening stock in Inventory Control. A user without cost access sees that material's stock cost and stock value, and no other costs." },
};

export function MaterialPricePermissions({ settings, history }: { settings: MaterialPriceSettings; history: MaterialPricePermissionChange[] }) {
  const router = useRouter();
  const [values, setValues] = useState(settings);
  // The page was refreshed with newer settings: show those.
  const [seen, setSeen] = useState(settings);
  if (seen !== settings) {
    setSeen(settings);
    setValues(settings);
  }
  const [saving, setSaving] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function toggle(role: MaterialPriceRole, right: MaterialPriceRight) {
    const enabled = !values[role][right];
    setSaving(`${role}:${right}`);
    setMessage(null);
    try {
      const result = await setMaterialPriceRightAction({ role, right, enabled });
      if (!result.ok) {
        setMessage({ tone: "error", text: result.error });
        return;
      }
      setValues((v) => ({ ...v, [role]: { ...v[role], [right]: enabled } }));
      setMessage({ tone: "ok", text: `Saved: “${RIGHT_LABEL[right].title}” is ${enabled ? "on" : "off"} for ${ROLE_LABEL[role]}.` });
      router.refresh();
    } catch {
      setMessage({ tone: "error", text: "Could not reach the server. The switch was not changed." });
    } finally {
      setSaving(null);
    }
  }

  return (
    <section id="material-prices" aria-labelledby="material-prices-title" className="mt-5 max-w-4xl rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
      <h2 id="material-prices-title" className="text-lg font-black text-[#111827]">Material Prices</h2>
      <p className="mt-1 text-sm text-[#4B5563]">
        Choose who may change prices. When a switch is off, prices the role may see stay visible but read-only. The System Administrator can always change prices.
      </p>
      <div className="mt-4 divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB]">
        <div className="hidden grid-cols-[minmax(0,1fr)_11rem_11rem] gap-3 bg-[#F9FAFB] px-4 py-2.5 text-sm font-bold text-[#374151] sm:grid">
          <span>Permission</span>
          {MATERIAL_PRICE_ROLES.map((role) => (
            <span key={role} className="text-center">{ROLE_LABEL[role]}</span>
          ))}
        </div>
        {MATERIAL_PRICE_RIGHTS.map((right) => (
          <div key={right} className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_11rem_11rem] sm:items-center">
            <div>
              <p className="text-sm font-semibold text-[#111827]">{RIGHT_LABEL[right].title}</p>
              <p className="text-sm text-[#4B5563]">{RIGHT_LABEL[right].help}</p>
            </div>
            {MATERIAL_PRICE_ROLES.map((role) => {
              const on = values[role][right];
              const busy = saving === `${role}:${right}`;
              return (
                <div key={role} className="flex items-center justify-between gap-3 sm:justify-center">
                  <span className="text-sm text-[#4B5563] sm:hidden">{ROLE_LABEL[role]}</span>
                  {isMaterialPriceRightAvailable(role, right) ? (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={`${RIGHT_LABEL[right].title} — ${ROLE_LABEL[role]}`}
                      disabled={saving !== null}
                      onClick={() => toggle(role, right)}
                      className="focus-ring inline-flex min-h-11 items-center gap-2 rounded-md px-2 disabled:opacity-60"
                    >
                      <span className={`relative h-6 w-11 shrink-0 rounded-full transition-colors motion-reduce:transition-none ${on ? "bg-[#ED1C24]" : "bg-[#9CA3AF]"}`} aria-hidden="true">
                        <span className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform motion-reduce:transition-none ${on ? "translate-x-5" : ""}`} />
                      </span>
                      <span className="w-7 text-left text-sm font-bold text-[#111827]">
                        {busy ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : on ? "On" : "Off"}
                      </span>
                    </button>
                  ) : (
                    <span className="inline-flex min-h-11 items-center gap-1.5 text-sm text-[#6B7280]">
                      <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                      No closure access
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <p role="status" aria-live="polite" className={`mt-3 min-h-5 text-sm font-semibold ${message?.tone === "error" ? "text-[#B91C1C]" : "text-green-700"}`}>
        {message?.text ?? ""}
      </p>
      {history.length > 0 ? (
        <details className="mt-1">
          <summary className="focus-ring inline-flex min-h-11 cursor-pointer items-center rounded text-sm font-bold text-[#111827]">Recent changes</summary>
          <ul className="space-y-1.5 text-sm text-[#4B5563]">
            {history.map((h) => (
              <li key={h.id}>
                {formatKuwaitDateTime(h.at)} — {h.by}: {RIGHT_LABEL[h.right as MaterialPriceRight]?.title ?? h.right}, {ROLE_LABEL[h.role as MaterialPriceRole] ?? h.role}:{" "}
                {h.from ? "On" : "Off"} → <strong className="text-[#111827]">{h.to ? "On" : "Off"}</strong>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
