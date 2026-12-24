import "server-only";

import { randomUUID } from "node:crypto";

import type { CurrentUserContext } from "@/lib/auth/context";
import type { prisma } from "@/lib/db/prisma";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { UploadProblem } from "@/lib/files/upload-contract";
import {
  checkDocumentDetails,
  DOCUMENT_CATEGORY_RULES,
  isDocumentCategory,
  kuwaitDateKey,
  legacyCategoryOf,
  storedDateKey,
  type AssetDocumentDetails,
  type DocumentCategory,
} from "@/lib/assets/document-rules";

// Asset Document Renewal (migration 20261225000000).
//
// One document has one or more VERSIONS (asset_documents rows sharing
// version_group_id). Exactly one version is current (superseded_at IS NULL);
// a renewal adds a new current version and marks the previous one superseded
// — never deleted, still viewable from Renewal History.
//
// Authoritative expiry: assets.registration_expiry_date and
// assets.insurance_expiry_date stay the dates the dashboard, vehicles list,
// reports, import and reminders read. Saving a current Vehicle Registration
// (Daftar) / Vehicle Insurance document sets the matching asset date in the
// SAME transaction as the document row (and the file link, see
// lib/files/independent-upload.ts) — so a failed save changes nothing and the
// stored file is removed. Other document types never touch the asset dates.
// While a current registration / insurance document exists, Edit Asset may
// not change that date (assertDocumentManagedExpiryUnchanged); without one
// (older vehicles), Edit Asset keeps working as before.

type DbClient = typeof prisma | BackendTransaction;

export const ASSET_DOCUMENT_EVENT_KEYS: Record<"asset_registration" | "asset_insurance" | "asset_document", string> = {
  asset_registration: "asset.registration_expiry",
  asset_insurance: "asset.insurance_expiry",
  asset_document: "asset.document_expiry",
};

export type AssetDocumentSaveInput = {
  assetId: string;
  details: AssetDocumentDetails;
  // The current version being renewed (null for a new document).
  renewsDocumentId: string | null;
  file: { name: string; type: string; size: number };
  path: string;
  clientUploadId: string;
};

export type AssetDocumentSaveResult = {
  documentId: string;
  versionGroupId: string;
  renewed: { id: string; expiryDate: string | null } | null;
  assetField: { field: "registration_expiry_date" | "insurance_expiry_date"; before: string | null; after: string | null } | null;
  category: DocumentCategory;
};

function dateOrNull(key: string): Date | null {
  return key ? new Date(`${key}T00:00:00Z`) : null;
}

/** Plain-language details check before any file is transferred (400). */
export function assertValidDocumentDetails(details: AssetDocumentDetails, now = new Date()) {
  const problem = checkDocumentDetails(details, kuwaitDateKey(now));
  if (problem) throw new UploadProblem(problem, 400);
}

/**
 * Saves a document version inside the upload transaction (after the file is
 * stored, before commit). Throws UploadProblem on a conflict; the caller's
 * transaction then rolls back and the stored file is removed.
 */
export async function saveAssetDocumentVersion(tx: BackendTransaction, actor: CurrentUserContext, input: AssetDocumentSaveInput): Promise<AssetDocumentSaveResult> {
  const { assetId, details } = input;
  const rule = DOCUMENT_CATEGORY_RULES[details.category];
  // One writer per asset at a time: concurrent renewals queue here and the
  // second one finds the version it meant to renew already superseded.
  const locked = await tx.$queryRaw<Array<{ id: string; registration_expiry_date: Date | null; insurance_expiry_date: Date | null }>>`
    SELECT id, registration_expiry_date, insurance_expiry_date FROM assets WHERE id = ${assetId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  const asset = locked[0];
  if (!asset) throw new UploadProblem("This asset was not found. Refresh the page.", 404);

  let previous: { id: string; version_group_id: string | null; document_category: string | null; document_type: string; expiry_date: Date | null } | null = null;
  if (input.renewsDocumentId) {
    const rows = await tx.$queryRaw<Array<{ id: string; asset_id: string; version_group_id: string | null; document_category: string | null; document_type: string; expiry_date: Date | null; superseded_at: Date | null }>>`
      SELECT id, asset_id, version_group_id, document_category, document_type, expiry_date, superseded_at
      FROM asset_documents WHERE id = ${input.renewsDocumentId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row || row.asset_id !== assetId) throw new UploadProblem("The document to renew was not found. Refresh the page.", 404);
    if (row.superseded_at) {
      throw new UploadProblem("This document was already renewed (possibly by someone else). Refresh the page to see the current version.", 409);
    }
    const previousCategory = isDocumentCategory(row.document_category) ? row.document_category : legacyCategoryOf(row.document_type);
    if (row.document_category && previousCategory !== details.category) {
      throw new UploadProblem("A renewal keeps the same document type. To add a different document, use Upload Document.", 400);
    }
    previous = row;
  } else if (rule.assetField) {
    const current = await tx.asset_documents.findFirst({
      where: { asset_id: assetId, document_category: details.category, superseded_at: null },
      select: { id: true },
    });
    if (current) {
      throw new UploadProblem(`This asset already has a current ${rule.label}. Use Renew Document on it so the earlier one is kept in its history.`, 409);
    }
  }

  const now = new Date();
  const id = randomUUID();
  const versionGroupId = previous ? (previous.version_group_id ?? previous.id) : id;
  if (previous) {
    // Free the "one current" slot first (unique indexes are checked per statement).
    await tx.asset_documents.update({
      where: { id: previous.id },
      data: { superseded_at: now, superseded_by: actor.userId, superseded_by_document_id: null, version_group_id: versionGroupId },
    });
  }
  await tx.asset_documents.create({
    data: {
      id,
      asset_id: assetId,
      client_upload_id: input.clientUploadId,
      document_type: rule.label,
      document_category: details.category,
      document_name: details.name.trim() || null,
      document_number: details.number.trim() || null,
      renewal_date: dateOrNull(details.renewalDate),
      expiry_date: dateOrNull(details.expiryDate),
      no_expiry: details.noExpiry,
      reminders_enabled: details.remindersEnabled,
      notes: details.notes.trim() || null,
      version_group_id: versionGroupId,
      file_name: input.file.name,
      file_path: input.path,
      content_type: input.file.type,
      file_size: input.file.size,
      uploaded_by: actor.userId,
    },
  });
  if (previous) {
    await tx.asset_documents.update({ where: { id: previous.id }, data: { superseded_by_document_id: id } });
  }

  let assetField: AssetDocumentSaveResult["assetField"] = null;
  if (rule.assetField) {
    const beforeDate = rule.assetField === "registration_expiry_date" ? asset.registration_expiry_date : asset.insurance_expiry_date;
    const after = details.expiryDate || null;
    const before = beforeDate ? storedDateKey(beforeDate) : null;
    if (before !== after) {
      await tx.assets.update({
        where: { id: assetId },
        data: { [rule.assetField]: dateOrNull(details.expiryDate), updated_by: actor.userId, updated_at: now },
      });
    }
    assetField = { field: rule.assetField, before, after };
  }

  // Reminders for the previous period no longer apply: mark them resolved
  // and archive their unread in-app notifications (kept, just hidden).
  const subjectType = rule.assetField === "registration_expiry_date" ? "asset_registration" : rule.assetField === "insurance_expiry_date" ? "asset_insurance" : "asset_document";
  const subjectIds = subjectType === "asset_document" ? (previous ? [previous.id] : []) : [assetId];
  if (subjectIds.length) {
    await tx.asset_expiry_reminders.updateMany({
      where: {
        subject_type: subjectType,
        subject_id: { in: subjectIds },
        resolved_at: null,
        ...(subjectType === "asset_document" ? {} : { expiry_date: details.expiryDate ? { not: dateOrNull(details.expiryDate)! } : undefined }),
      },
      data: { resolved_at: now, updated_at: now },
    });
    await tx.notifications.updateMany({
      where: {
        event_key: ASSET_DOCUMENT_EVENT_KEYS[subjectType],
        entity_id: { in: subjectIds },
        archived_at: null,
        is_read: false,
        ...(subjectType === "asset_document" ? {} : { NOT: { metadata: { path: ["expiry_date"], equals: details.expiryDate } } }),
      },
      data: { is_read: true, read_at: now, archived_at: now },
    });
  }

  return {
    documentId: id,
    versionGroupId,
    renewed: previous ? { id: previous.id, expiryDate: previous.expiry_date ? storedDateKey(previous.expiry_date) : null } : null,
    assetField,
    category: details.category,
  };
}

// ── Reads ────────────────────────────────────────────────────────────────────

export type AssetDocumentRow = {
  id: string;
  versionGroupId: string;
  category: DocumentCategory;
  legacy: boolean;
  typeLabel: string;
  name: string | null;
  number: string | null;
  renewalDate: string | null;
  expiryDate: string | null;
  noExpiry: boolean;
  remindersEnabled: boolean;
  notes: string | null;
  fileName: string;
  contentType: string | null;
  uploadedAt: string;
  uploadedById: string | null;
  supersededAt: string | null;
  supersededById: string | null;
  versionCount: number;
};

function toRow(d: {
  id: string; version_group_id: string | null; document_category: string | null; document_type: string; document_name: string | null; document_number: string | null;
  renewal_date: Date | null; expiry_date: Date | null; no_expiry: boolean; reminders_enabled: boolean; notes: string | null; file_name: string; content_type: string | null;
  created_at: Date; uploaded_by: string | null; superseded_at: Date | null; superseded_by: string | null;
}, versionCount: number): AssetDocumentRow {
  const legacy = !isDocumentCategory(d.document_category);
  const category = legacy ? legacyCategoryOf(d.document_type) : (d.document_category as DocumentCategory);
  return {
    id: d.id,
    versionGroupId: d.version_group_id ?? d.id,
    category,
    legacy,
    typeLabel: legacy ? d.document_type : DOCUMENT_CATEGORY_RULES[category].label,
    name: d.document_name,
    number: d.document_number,
    renewalDate: d.renewal_date ? storedDateKey(d.renewal_date) : null,
    expiryDate: d.expiry_date ? storedDateKey(d.expiry_date) : null,
    noExpiry: d.no_expiry,
    remindersEnabled: d.reminders_enabled,
    notes: d.notes,
    fileName: d.file_name,
    contentType: d.content_type,
    uploadedAt: d.created_at.toISOString(),
    uploadedById: d.uploaded_by,
    supersededAt: d.superseded_at?.toISOString() ?? null,
    supersededById: d.superseded_by,
    versionCount,
  };
}

const DOC_SELECT = {
  id: true, version_group_id: true, document_category: true, document_type: true, document_name: true, document_number: true,
  renewal_date: true, expiry_date: true, no_expiry: true, reminders_enabled: true, notes: true, file_name: true, file_path: true,
  content_type: true, created_at: true, uploaded_by: true, superseded_at: true, superseded_by: true,
} as const;

/** Current documents of an asset (one row per document) plus every version for Renewal History. Caller checked assets.view. */
export async function getAssetDocuments(db: DbClient, assetId: string) {
  const all = await db.asset_documents.findMany({ where: { asset_id: assetId }, select: DOC_SELECT, orderBy: { created_at: "desc" } });
  const countByGroup = new Map<string, number>();
  for (const d of all) countByGroup.set(d.version_group_id ?? d.id, (countByGroup.get(d.version_group_id ?? d.id) ?? 0) + 1);
  const rows = all.map((d) => ({ row: toRow(d, countByGroup.get(d.version_group_id ?? d.id) ?? 1), path: d.file_path }));
  return {
    current: rows.filter((r) => !r.row.supersededAt),
    history: rows,
  };
}

/** Current registration / insurance documents per asset, keyed "<asset id>:<category>" (dashboard / expired list). */
export async function getCurrentVehicleDocuments(db: DbClient, assetIds: string[]): Promise<Map<string, { id: string; path: string; expiryDate: string | null }>> {
  if (assetIds.length === 0) return new Map();
  const rows = await db.asset_documents.findMany({
    where: { asset_id: { in: assetIds }, document_category: { in: ["vehicle_registration", "vehicle_insurance"] }, superseded_at: null },
    select: { id: true, asset_id: true, document_category: true, file_path: true, expiry_date: true },
  });
  return new Map(rows.map((r) => [`${r.asset_id}:${r.document_category}`, { id: r.id, path: r.file_path, expiryDate: r.expiry_date ? storedDateKey(r.expiry_date) : null }]));
}

export const DOCUMENT_MANAGED_EXPIRY_MESSAGE =
  "This date comes from the asset's current document. To change it, open the Documents tab and use Renew Document, so the new document and its dates are kept together.";

/**
 * Edit Asset: while a current Vehicle Registration / Insurance document
 * exists, its asset date can only change through Renew Document. Returns the
 * message to show, or null. A date that is unchanged (or not sent) passes.
 */
export async function documentManagedExpiryProblem(
  db: DbClient,
  assetId: string,
  submitted: { registration_expiry_date?: Date | null; insurance_expiry_date?: Date | null }
): Promise<string | null> {
  const [asset, docs] = await Promise.all([
    db.assets.findUnique({ where: { id: assetId }, select: { registration_expiry_date: true, insurance_expiry_date: true } }),
    db.asset_documents.findMany({
      where: { asset_id: assetId, superseded_at: null, document_category: { in: ["vehicle_registration", "vehicle_insurance"] } },
      select: { document_category: true },
    }),
  ]);
  if (!asset) return null;
  const key = (d: Date | null | undefined) => (d ? storedDateKey(d) : null);
  for (const doc of docs) {
    const field = doc.document_category === "vehicle_registration" ? "registration_expiry_date" : "insurance_expiry_date";
    if (!(field in submitted) || submitted[field] === undefined) continue;
    if (key(submitted[field]) !== key(asset[field])) return DOCUMENT_MANAGED_EXPIRY_MESSAGE;
  }
  return null;
}

/** Which asset dates are managed by a current document (Edit Asset shows them read-only). */
export async function documentManagedExpiryFields(db: DbClient, assetId: string): Promise<{ registration: boolean; insurance: boolean }> {
  const docs = await db.asset_documents.findMany({
    where: { asset_id: assetId, superseded_at: null, document_category: { in: ["vehicle_registration", "vehicle_insurance"] } },
    select: { document_category: true },
  });
  return {
    registration: docs.some((d) => d.document_category === "vehicle_registration"),
    insurance: docs.some((d) => d.document_category === "vehicle_insurance"),
  };
}
