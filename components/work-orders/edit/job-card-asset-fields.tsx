"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { AssetCombobox } from "@/components/work-orders/edit/asset-combobox";
import { assetSeen, chooseAsset, type JobCardAssetChoice, type JobCardAssetDraft, type LocationChoice } from "@/lib/work-orders/job-card-asset";

// Machine / Asset, Job location and the details copied from the asset. A
// different asset fills them at once, in the form only; Save Changes sends
// the choice and the server reads the details from the asset itself.

const input = "focus-ring mt-1 min-h-11 w-full rounded-md border border-[#E5E7EB] px-3 py-2 read-only:bg-[#F9FAFB] read-only:text-[#374151]";
const help = "mt-1 text-xs leading-relaxed text-[#6B7280]";

export function JobCardAssetFields({
  saved,
  assets,
  savedAsset,
  freshAsset,
  onDirty,
}: {
  saved: JobCardAssetDraft;
  /** Assets that can be chosen. */
  assets: JobCardAssetChoice[];
  /** The Job Card's own asset, also when it was removed from the register. */
  savedAsset: JobCardAssetChoice | null;
  /** Latest details of the chosen asset, after a save refused because they changed. */
  freshAsset: JobCardAssetChoice | null;
  onDirty: () => void;
}) {
  const [draft, setDraft] = useState(saved);
  const [selected, setSelected] = useState(savedAsset);
  const [choice, setChoice] = useState<LocationChoice | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const changed = draft.assetId !== saved.assetId;

  function apply(to: JobCardAssetChoice | null) {
    const next = chooseAsset(draft, saved, selected, to);
    setDraft(next.draft);
    setChoice(next.choice);
    setSelected(to);
  }
  const [seenFresh, setSeenFresh] = useState(freshAsset);
  if (freshAsset !== seenFresh) {
    setSeenFresh(freshAsset);
    if (freshAsset && freshAsset.id === draft.assetId && changed) apply(freshAsset);
  }

  const copied = (name: "asset_category" | "serial_number" | "plate_number", key: "category" | "serial" | "plate", label: string) => (
    <label className="block">
      <span className="text-sm font-semibold text-[#111827]">{label}</span>
      <input className={input} name={name} value={draft[key]} readOnly={changed && selected !== null} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
    </label>
  );

  return (
    <>
      <div>
        <AssetCombobox
          assets={freshAsset ? assets.map((a) => (a.id === freshAsset.id ? freshAsset : a)) : assets}
          selected={selected}
          onChoose={(asset) => {
            if (!asset) return setUnlinking(true);
            apply(asset);
            onDirty();
          }}
        />
        <input type="hidden" name="asset_id" value={draft.assetId} />
        {changed && selected ? <input type="hidden" name="asset_seen" value={assetSeen(selected)} /> : null}
        <p id="job-card-asset-help" className={help}>Choosing a different asset updates its details on this Job Card. The asset record stays unchanged.</p>
      </div>
      <div>
        <label className="block">
          <span className="text-sm font-semibold text-[#111827]">Job location</span>
          <input
            className={input}
            name="job_location"
            value={draft.location}
            onChange={(e) => {
              setDraft({ ...draft, location: e.target.value });
              setChoice(null);
            }}
          />
        </label>
        {choice ? (
          <div role="group" aria-label="Job location" className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-[#111827]">
            <p className="break-words">
              This Job Card’s location is <strong>{choice.own}</strong>. The new asset is at <strong>{choice.asset}</strong>.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {([["Keep job location", choice.own], ["Use asset location", choice.asset]] as const).map(([label, location]) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={draft.location === location}
                  onClick={() => {
                    setDraft({ ...draft, location });
                    onDirty();
                  }}
                  className={`focus-ring min-h-11 rounded-md border px-3 font-bold ${draft.location === location ? "border-[#111827] bg-[#111827] text-white" : "border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-3 md:col-span-2">
        {copied("asset_category", "category", "Asset category")}
        {copied("serial_number", "serial", "Serial number")}
        {copied("plate_number", "plate", "Plate number")}
      </div>
      {unlinking ? (
        <UnlinkDialog
          onKeep={() => setUnlinking(false)}
          onClear={() => {
            setUnlinking(false);
            apply(null);
            onDirty();
          }}
        />
      ) : null}
    </>
  );
}

function UnlinkDialog({ onKeep, onClear }: { onKeep: () => void; onClear: () => void }) {
  const keepRef = useRef(onKeep);
  useEffect(() => {
    keepRef.current = onKeep;
  });
  useEffect(() => {
    document.getElementById("unlink-asset-keep")?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && keepRef.current();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div role="alertdialog" aria-modal="true" aria-labelledby="unlink-asset-heading" aria-describedby="unlink-asset-message" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
        <h2 id="unlink-asset-heading" className="text-lg font-black text-[#111827]">Remove the asset from this Job Card?</h2>
        <p id="unlink-asset-message" className="mt-3 text-base text-[#374151]">
          Its category, serial number, plate number and asset location are cleared here. A job location you typed and all other details stay. Nothing is saved until Save Changes.
        </p>
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button id="unlink-asset-keep" type="button" variant="secondary" onClick={onKeep} className="min-h-11">Keep Asset</Button>
          <Button type="button" variant="danger" onClick={onClear} className="min-h-11">Remove Asset</Button>
        </div>
      </div>
    </div>
  );
}
