// Machine / Asset on Edit Job Card: finding an asset, and what choosing
// another one changes on the Job Card (client-safe, pure).

/** An asset as the picker shows it. `location` is where it is now: its active site, else its registered location or department. */
export type JobCardAssetChoice = {
  id: string;
  code: string;
  name: string;
  /** Brand and model, for the search. */
  make: string;
  category: string;
  serial: string;
  plate: string;
  chassis: string;
  fileNo: string;
  location: string;
  atSite: boolean;
  /** Every text that is this asset's own location, for telling a typed job location apart. */
  ownLocations: string[];
};

/** The Job Card fields that are copied from its asset. */
export type JobCardAssetDraft = { assetId: string; category: string; serial: string; plate: string; location: string };

type CopiedAsset = Pick<JobCardAssetChoice, "category" | "serial" | "plate">;

/**
 * The same copy the New Job Card form makes: the asset's own serial number
 * only. A chassis number is a different field and is never used for it.
 */
export const copiedFromAsset = (asset: CopiedAsset | null): CopiedAsset =>
  asset ? { category: asset.category, serial: asset.serial, plate: asset.plate } : { category: "", serial: "", plate: "" };

const squeeze = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

export type LocationChoice = { own: string; asset: string };

/**
 * The draft after choosing `to` (null = No asset selected). A location typed
 * by staff is kept, and `choice` offers the asset's; one that came from the
 * previous asset is replaced, by nothing when the new asset has none.
 * Going back to the saved asset brings back what the Job Card had.
 */
export function chooseAsset(
  draft: JobCardAssetDraft,
  saved: JobCardAssetDraft,
  from: JobCardAssetChoice | null,
  to: JobCardAssetChoice | null
): { draft: JobCardAssetDraft; choice: LocationChoice | null } {
  const back = to !== null && to.id === saved.assetId;
  const details = back ? { category: saved.category, serial: saved.serial, plate: saved.plate } : copiedFromAsset(to);
  const location = back ? saved.location : to?.location ?? "";
  const typed = squeeze(draft.location) !== "" && !(from?.ownLocations ?? []).some((own) => squeeze(own) === squeeze(draft.location));
  return {
    draft: { assetId: to?.id ?? "", ...details, location: typed ? draft.location : location },
    choice: typed && location && squeeze(location) !== squeeze(draft.location) ? { own: draft.location, asset: location } : null,
  };
}

/** What the user saw of the asset; the save is refused when it is no longer so. */
export const assetSeen = (a: JobCardAssetChoice) => JSON.stringify([a.category, a.serial, a.plate, a.location]);

const compact = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Every word typed must be found; spaces and dashes in numbers do not matter. */
export function findAssets(assets: JobCardAssetChoice[], query: string): JobCardAssetChoice[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return assets;
  const whole = compact(query);
  return assets.filter((a) => {
    const fields = [a.code, a.name, a.make, a.plate, a.serial, a.chassis, a.fileNo];
    const text = fields.join("\n").toLowerCase();
    return words.every((w) => text.includes(w)) || (whole.length > 2 && fields.some((f) => compact(f).includes(whole)));
  });
}
