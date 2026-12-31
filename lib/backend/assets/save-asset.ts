import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import {
  ASSET_FIELD_LABELS,
  ASSET_FORM_FIELDS,
  EMPTY_ASSET_VALUES,
  assetCodeToken,
  assetFormValues,
  formatAssetDate,
  normalModelInput,
  setNoteField,
  validateAssetValues,
  type AssetFieldErrors,
  type AssetFormField,
  type AssetFormValues,
} from "@/lib/assets/asset-form-rules";
import { NEEDS_REVIEW_LEAF, extractBrand, resolveModelAndYear } from "@/lib/assets/asset-excel-mapping";
import { documentManagedExpiryProblem } from "@/lib/backend/assets/documents";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { ASSET_MANAGE_DENIED_MESSAGE, canEditAssetDetails, canMoveAssets, canSetAssetStatus } from "@/lib/security/permissions";

// Add Asset / Edit Asset. An edit writes only the fields that changed: every
// other column (department, readings, service dates, insurance date, …) and
// every linked record stays as it is.

export class AssetSaveProblem extends Error {
  readonly fieldErrors: AssetFieldErrors;
  constructor(message: string, fieldErrors: AssetFieldErrors = {}) {
    super(message);
    this.fieldErrors = fieldErrors;
  }
}

export type AssetSaveInput = {
  id: string | null;
  // Edit: assets.updated_at as the form was opened (ISO). Someone else's
  // later change is never overwritten.
  version: string | null;
  // Add: the same id saved twice returns the first asset, not a second one.
  submissionId: string | null;
  // A field that is not sent stays unchanged (edit) or empty (add).
  values: Partial<AssetFormValues>;
};

export type SavedAsset = { id: string; assetCode: string; assetName: string; category: string; created: boolean; changed: string[] };

const CHECK_FIELDS = "Check the highlighted fields.";
export const ASSET_CHANGED_MESSAGE = "This asset was changed by someone else after you opened it. Nothing was saved. Close this form and open it again to see the latest details.";
const STATUS_DENIED = "You cannot change the asset status. Ask the Maintenance Manager.";
const SITE_DENIED = "This asset is at a site. Its location changes through Receive Back.";

const orNull = (value: string) => (value ? value : null);

async function assertKnownCategory(tx: BackendTransaction, category: string) {
  // Set by the Excel import only; an asset that has it keeps it until edited.
  if (category === NEEDS_REVIEW_LEAF) throw new AssetSaveProblem(CHECK_FIELDS, { category: "Select the asset's real type." });
  const [used, listed] = await Promise.all([
    tx.assets.findFirst({ where: { category, deleted_at: null }, select: { id: true } }),
    tx.asset_categories.findFirst({ where: { name: category, is_active: true, parent_id: { not: null } }, select: { id: true } }),
  ]);
  if (!used && !listed) throw new AssetSaveProblem(CHECK_FIELDS, { category: "Select an asset type from the list." });
}

/** Column values for the given form fields. */
function columnsFor(fields: AssetFormField[], v: AssetFormValues, notes: string | null) {
  const data: Record<string, string | number | Date | null> = {};
  let nextNotes = notes;
  for (const field of fields) {
    if (field === "model_input") {
      const { model, modelYear } = resolveModelAndYear(v.model_input);
      data.model = model;
      data.model_year = modelYear;
    } else if (field === "file_number" || field === "colour") {
      nextNotes = setNoteField(nextNotes, field, v[field]);
      data.notes = nextNotes;
    } else if (field === "registration_expiry_date") {
      data.registration_expiry_date = v.registration_expiry_date ? new Date(`${v.registration_expiry_date}T00:00:00Z`) : null;
    } else if (field === "asset_name") {
      data.asset_name = v.asset_name;
      data.brand = extractBrand(v.asset_name);
    } else if (field === "category" || field === "status") {
      data[field] = v[field];
    } else {
      data[field] = orNull(v[field]);
    }
  }
  return data;
}

const shown = (field: AssetFormField, value: string) => {
  const text = field === "registration_expiry_date" ? formatAssetDate(value) : value;
  return text ? `"${text.length > 60 ? `${text.slice(0, 60)}…` : text}"` : "empty";
};

export async function saveAsset(context: CurrentUserContext, input: AssetSaveInput): Promise<SavedAsset> {
  if (!canEditAssetDetails(context)) throw new AssetSaveProblem(ASSET_MANAGE_DENIED_MESSAGE);

  const sent: Partial<AssetFormValues> = {};
  for (const field of ASSET_FORM_FIELDS) {
    const raw = input.values[field];
    if (raw !== undefined) sent[field] = field === "model_input" ? normalModelInput(raw) : raw.trim();
  }
  return withBackendTransaction(context.userId, (tx) => (input.id ? updateAsset(tx, context, input.id, input.version, sent) : createAsset(tx, context, input.submissionId, sent)));
}

async function createAsset(tx: BackendTransaction, context: CurrentUserContext, submissionId: string | null, sent: Partial<AssetFormValues>): Promise<SavedAsset> {
  // One at a time: a repeated click finds the first save, and two people
  // never get the same number.
  await tx.$executeRaw`select pg_advisory_xact_lock(hashtext('asset-register-create'))`;
  if (submissionId) {
    const earlier = await tx.audit_logs.findFirst({
      where: { action: "asset.create", entity_type: "asset", actor_id: context.userId, metadata: { path: ["submission_id"], equals: submissionId } },
      select: { entity_id: true },
    });
    const saved = earlier?.entity_id ? await tx.assets.findUnique({ where: { id: earlier.entity_id }, select: { id: true, asset_code: true, asset_name: true, category: true } }) : null;
    if (saved) return { id: saved.id, assetCode: saved.asset_code, assetName: saved.asset_name, category: saved.category, created: true, changed: [] };
  }

  const v: AssetFormValues = { ...EMPTY_ASSET_VALUES, ...sent };
  const fieldErrors = validateAssetValues(v);
  if (Object.keys(fieldErrors).length) throw new AssetSaveProblem(CHECK_FIELDS, fieldErrors);
  if (v.status !== "Active" && !canSetAssetStatus(context)) throw new AssetSaveProblem(STATUS_DENIED, { status: STATUS_DENIED });
  await assertKnownCategory(tx, v.category);

  const prefix = `AST-${assetCodeToken(v.category)}-`;
  // The highest number ever used (deleted assets included), so a gap in the
  // numbers can never produce a code that already exists.
  const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
    select coalesce(max(substring(asset_code from ${prefix.length + 1}::int)::int), 0)::int as last
    from public.assets where left(asset_code, ${prefix.length}::int) = ${prefix} and substring(asset_code from ${prefix.length + 1}::int) ~ '^[0-9]{1,9}$'`;
  const row = await tx.assets.create({
    data: {
      ...columnsFor([...ASSET_FORM_FIELDS], v, null),
      asset_name: v.asset_name,
      category: v.category,
      asset_code: `${prefix}${String(last + 1).padStart(4, "0")}`,
      created_by: context.userId,
      updated_by: context.userId,
    },
    select: { id: true, asset_code: true, asset_name: true, category: true },
  });
  await tx.audit_logs.create({
    data: {
      actor_id: context.userId, action: "asset.create", entity_type: "asset", entity_id: row.id,
      summary: `Created asset ${row.asset_code}`,
      metadata: { category: v.category, status: v.status, ...(submissionId ? { submission_id: submissionId } : {}) },
    },
  });
  return { id: row.id, assetCode: row.asset_code, assetName: row.asset_name, category: row.category, created: true, changed: [] };
}

async function updateAsset(tx: BackendTransaction, context: CurrentUserContext, id: string, version: string | null, sent: Partial<AssetFormValues>): Promise<SavedAsset> {
  await tx.$queryRaw`select id from public.assets where id = ${id}::uuid for update`;
  const asset = await tx.assets.findFirst({ where: { id, deleted_at: null } });
  if (!asset) throw new AssetSaveProblem("This asset is no longer in the register.");

  const before = assetFormValues(asset);
  const changed = ASSET_FORM_FIELDS.filter((field) => sent[field] !== undefined && sent[field] !== before[field].trim());
  const after: AssetFormValues = { ...before, ...sent };
  const result = (assetName: string, category: string, labels: string[]): SavedAsset => ({ id, assetCode: asset.asset_code, assetName, category, created: false, changed: labels });
  if (changed.length === 0) return result(asset.asset_name, asset.category, []);

  if (version !== asset.updated_at.toISOString()) throw new AssetSaveProblem(ASSET_CHANGED_MESSAGE);
  if (changed.includes("status") && !canSetAssetStatus(context)) throw new AssetSaveProblem(STATUS_DENIED, { status: STATUS_DENIED });
  if (changed.includes("location") && !canMoveAssets(context)) {
    const atSite = await tx.asset_movements.findFirst({ where: { asset_id: id, status: "ACTIVE" }, select: { id: true } });
    if (atSite) throw new AssetSaveProblem(SITE_DENIED, { location: SITE_DENIED });
  }
  const fieldErrors = validateAssetValues(Object.fromEntries(changed.map((field) => [field, after[field]])));
  if (Object.keys(fieldErrors).length) throw new AssetSaveProblem(CHECK_FIELDS, fieldErrors);
  if (changed.includes("category")) await assertKnownCategory(tx, after.category);

  const data = columnsFor(changed, after, asset.notes);
  if (changed.includes("registration_expiry_date")) {
    const managed = await documentManagedExpiryProblem(tx, id, { registration_expiry_date: data.registration_expiry_date as Date | null });
    if (managed) throw new AssetSaveProblem(managed, { registration_expiry_date: managed });
  }

  await tx.assets.update({ where: { id }, data: { ...data, updated_by: context.userId } });
  const labels = changed.map((field) => ASSET_FIELD_LABELS[field]);
  await tx.audit_logs.create({
    data: {
      actor_id: context.userId, action: "asset.update", entity_type: "asset", entity_id: id,
      summary: `Updated asset ${asset.asset_code}: ${changed.map((f) => `${ASSET_FIELD_LABELS[f]} ${shown(f, before[f])} → ${shown(f, after[f])}`).join("; ")}`,
      metadata: { category: after.category, status: after.status, changes: Object.fromEntries(changed.map((f) => [f, { before: before[f], after: after[f] }])) },
    },
  });
  return result(after.asset_name, after.category, labels);
}
