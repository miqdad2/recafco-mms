import "server-only";

import { stageUpload } from "./upload-stage";
import { access } from "node:fs/promises";
import type { CurrentUserContext } from "@/lib/auth/context";
import { writeAuditLog } from "@/lib/audit/log";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { prisma } from "@/lib/db/prisma";
import { notifyByEvent } from "@/lib/notifications/service";
import { deletePrivateFileIfExists, resolveUploadPath } from "./local-storage";
import { uploadDestination } from "./upload-access";
import { UploadProblem, type AttachmentRequest } from "./upload-contract";
import { ATTACHMENT_POLICY, formatMegabytes } from "./upload-policy";
import { safeStorageName } from "./validation";
import { assertValidDocumentDetails, saveAssetDocumentVersion, type AssetDocumentSaveResult } from "@/lib/backend/assets/documents";
import type { AssetDocumentDetails } from "@/lib/assets/document-rules";

function documentDetails(input: AttachmentRequest): AssetDocumentDetails | null {
  const d = input.assetDocument;
  if (!d) return null;
  return { category: d.category, name: d.name, number: d.number, renewalDate: d.renewalDate, expiryDate: d.expiryDate, noExpiry: d.noExpiry, remindersEnabled: d.remindersEnabled, notes: d.notes };
}

type Destination = Awaited<ReturnType<typeof uploadDestination>>;

function purchaseSlot(category: string) {
  if (category === "quotation") return "quotation_file_path";
  if (category === "invoice") return "invoice_file_path";
  return "delivery_note_file_path";
}

async function isLinked(tx: BackendTransaction, input: AttachmentRequest, path: string) {
  const where = { client_upload_id: input.id, file_path: path };
  switch (input.kind) {
    case "purchase": return tx.purchase_requests.count({ where: { id: input.parent, [purchaseSlot(input.category)]: path } });
    case "asset": return tx.asset_documents.count({ where: { ...where, asset_id: input.parent } });
    case "contract":
    case "new-contract": return tx.service_contract_attachments.count({ where: { ...where, service_contract_id: input.parent } });
    case "materials":
    case "new-materials": return tx.parts_request_attachments.count({ where: { ...where, parts_request_id: input.parent } });
    default: return tx.work_order_attachments.count({ where: { ...where, work_order_id: input.parent } });
  }
}

async function link(tx: BackendTransaction, actor: CurrentUserContext, input: AttachmentRequest, dest: Destination, file: Pick<File, "name" | "type" | "size">, path: string): Promise<AssetDocumentSaveResult | void> {
  const data = { client_upload_id: input.id, file_name: file.name, file_size: file.size, file_path: path, content_type: file.type, uploaded_by: actor.userId };
  const { category, parent } = input;
  switch (dest.entity) {
    case "purchase_request":
      await tx.purchase_requests.update({
        where: { id: parent },
        data: { [purchaseSlot(category)]: path, [category + "_file_name"]: file.name, updated_by: actor.userId },
      });
      break;
    case "asset": {
      // Asset Document Renewal: document details, superseding and the asset
      // expiry date in this same transaction (lib/backend/assets/documents.ts).
      const details = documentDetails(input);
      if (details) {
        return saveAssetDocumentVersion(tx, actor, {
          assetId: parent, details, renewsDocumentId: input.assetDocument?.renewsDocumentId ?? null,
          file: { name: file.name, type: file.type, size: file.size }, path, clientUploadId: input.id,
        });
      }
      await tx.asset_documents.create({ data: { ...data, asset_id: parent, document_type: category } });
      break;
    }
    case "service_contract":
      await tx.service_contract_attachments.create({
        data: { ...data, service_contract_id: parent, asset_id: dest.folder, document_type: category, remarks: input.remarks || null },
      });
      break;
    case "parts_request":
      await tx.parts_request_attachments.create({ data: { ...data, work_order_id: dest.folder, parts_request_id: parent, attachment_type: category } });
      break;
    case "work_order":
      await tx.work_order_attachments.create({ data: { ...data, work_order_id: parent, attachment_type: category } });
  }
}

export async function independentUpload(request: Request, actor: CurrentUserContext, input: AttachmentRequest) {
  const meta = {
    ip: request.headers.get("x-forwarded-for") ?? request.headers.get("x-real-ip") ?? "unknown",
    ua: request.headers.get("user-agent") ?? "",
  };
  const dest = await uploadDestination(prisma, actor, input).catch(async error => {
    if (error instanceof UploadProblem && error.status === 403) {
      const entityType = input.kind === "purchase" ? "purchase_request" : input.kind === "asset" ? "asset"
        : input.kind.endsWith("contract") ? "service_contract"
        : input.kind.endsWith("materials") ? "parts_request" : "work_order";
      await writeAuditLog({
        actorId: actor.userId, entityType, entityId: input.parent, action: "file.upload_denied",
        summary: "Attachment upload denied", metadata: { ...meta, uploadId: input.id, kind: input.kind },
      }).catch(() => console.error("Upload denial audit failed", input.id));
    }
    throw error;
  });
  if (input.assetDocument) {
    // Checked before any byte is transferred; checked again in the transaction.
    if (input.kind !== "asset") throw new UploadProblem("Document details belong to asset files only.");
    assertValidDocumentDetails(documentDetails(input)!);
  }
  const staged = await stageUpload(request, input);
  const { file, fingerprint } = staged;
  const { id, batch, parent, kind } = input;
  const owner = actor.userId;
  const conflict = new UploadProblem("This upload belongs to a different file or record. Check the saved record.", 409);
  let written: string | undefined;
  let replay: boolean;
  let savedDocument: AssetDocumentSaveResult | undefined;
  try {
    replay = await withBackendTransaction(owner, async tx => {
      // Same order across workers. Serialize retries before exclusive creation,
      // then serialize batch accounting (including simultaneous last slots).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"upload:" + id}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"batch:" + batch}, 0))`;
      const current = await uploadDestination(tx, actor, input);
      if (current.folder !== dest.folder) throw conflict;
      const previous = await tx.attachment_uploads.findUnique({ where: { id } });
      if (previous) {
        if (previous.actor_id !== owner || previous.parent_id !== parent || previous.batch_id !== batch ||
            previous.kind !== kind || previous.fingerprint !== fingerprint) throw conflict;
        if (!await isLinked(tx, input, previous.file_path)) {
          throw new UploadProblem("This attachment was removed or replaced. Check the saved record.", 409);
        }
        await access(resolveUploadPath(dest.bucket, previous.file_path));
        return true;
      }
      const others = await tx.attachment_uploads.findMany({
        where: { batch_id: batch }, select: { parent_id: true, kind: true, actor_id: true, file_size: true },
      });
      if (others.some(row => row.parent_id !== parent || row.actor_id !== owner || row.kind !== kind)) throw conflict;
      const max = kind === "purchase" || kind === "receipt" ? 1 : ATTACHMENT_POLICY.maxFilesPerBatch;
      if (others.length >= max) throw new UploadProblem(`This batch already contains ${max} file(s).`, 409);
      if (others.reduce((n, row) => n + row.file_size, file.size) > ATTACHMENT_POLICY.maxBatchBytes) {
        throw new UploadProblem(`These files exceed the ${formatMegabytes(ATTACHMENT_POLICY.maxBatchBytes)} total limit.`, 413);
      }
      if (request.signal.aborted) throw new UploadProblem("Transfer interrupted.", 408);
      written = await staged.publish(dest.bucket, dest.folder);
      if (request.signal.aborted) throw new UploadProblem("Transfer interrupted.", 408);
      savedDocument = (await link(tx, actor, input, dest, file, written)) ?? undefined;
      await tx.attachment_uploads.create({ data: {
        id, batch_id: batch, actor_id: owner, parent_id: parent, kind, fingerprint,
        file_size: file.size, file_path: written,
      } });
      return false;
    });
  } catch (error) {
    if (written) {
      // A lost COMMIT response is ambiguous. Only unlink a path proven to be
      // ours and uncommitted. If the DB is unavailable leave it for review.
      const saved = await withBackendTransaction(owner, async tx => {
        // Wait for the first transaction to finish even on a lost connection.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"upload:" + id}, 0))`;
        return tx.attachment_uploads.findUnique({ where: { id }, select: { file_path: true } });
      }).catch(() => undefined);
      if (saved !== undefined && saved?.file_path !== written) await deletePrivateFileIfExists(dest.bucket, written);
      if (saved === undefined) console.error("Upload needs storage reconciliation", id);
    }
    throw error;
  } finally {
    await staged.discard();
  }

  if (!replay && savedDocument) {
    await writeAuditLog({
      actorId: owner,
      action: savedDocument.renewed ? "asset.document_renewed" : "asset.document_uploaded",
      entityType: "asset",
      entityId: parent,
      summary: `${savedDocument.renewed ? "Renewed" : "Uploaded"} ${input.category}${savedDocument.assetField && savedDocument.assetField.before !== savedDocument.assetField.after ? ` — ${savedDocument.assetField.field === "registration_expiry_date" ? "registration" : "insurance"} expiry ${savedDocument.assetField.before ?? "not set"} → ${savedDocument.assetField.after ?? "not set"}` : ""}`,
      metadata: {
        document_id: savedDocument.documentId,
        version_group_id: savedDocument.versionGroupId,
        document_category: savedDocument.category,
        renewed_document_id: savedDocument.renewed?.id ?? null,
        previous_expiry_date: savedDocument.renewed?.expiryDate ?? null,
        renewal_date: input.assetDocument?.renewalDate || null,
        expiry_date: input.assetDocument?.expiryDate || null,
        no_expiry: input.assetDocument?.noExpiry ?? false,
        asset_field: savedDocument.assetField?.field ?? null,
        asset_field_before: savedDocument.assetField?.before ?? null,
        asset_field_after: savedDocument.assetField?.after ?? null,
        actor_role: actor.role?.slug ?? null,
        fileName: file.name,
        uploadId: id,
      },
    }).catch(() => console.error("Asset document audit failed", id));
  }
  if (!replay) {
    await writeAuditLog({
      actorId: owner, action: kind === "purchase" ? "file.uploaded" : "file.upload",
      entityType: dest.entity, entityId: parent, summary: `Uploaded ${input.category}`,
      metadata: { ...meta, fileName: file.name, bucket: dest.bucket, remarks: input.remarks, uploadId: id, fileType: input.category },
    }).catch(() => console.error("Upload audit failed", id));
    if (kind === "job" || kind === "asset" || kind === "purchase") {
      await notifyByEvent({
        eventKey: "file.uploaded", entityType: dest.entity, entityId: parent, actorId: owner,
        recipientRoles: kind === "purchase" ? ["purchase_officer", "finance_manager"] : ["maintenance_manager"],
        metadata: { entity_type: dest.entity, file_name: safeStorageName(file.name), action_url: dest.url },
        actionUrl: dest.url, actionLabel: "Open record",
      }).catch(() => console.error("Upload notification failed", id));
    }
  }
  return { ok: true, id, replay };
}
