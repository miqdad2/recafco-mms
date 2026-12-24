import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { getPartsRequestVisibilityFilter } from "@/lib/parts-requests/visibility";
import { canManageAssetDocuments, canManageServiceContracts } from "@/lib/security/permissions";
import { canManageOfflineInventory } from "@/lib/store/offline-inventory-data";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { isRecentCreation, UploadProblem, type AttachmentRequest } from "./upload-contract";

function deny(): never {
  throw new UploadProblem("You cannot add files to this record. Check your access or reopen the record.", 403);
}

// A creation batch is the original submission, not a general upload grant.
// Only its author can use it. The normal tab never uses this permission path.
export async function uploadDestination(db: BackendTransaction, actor: CurrentUserContext, input: AttachmentRequest) {
  const { parent, batch, kind, category } = input;
  const can = (permission: CurrentUserContext["permissions"][number]) => actor.role?.slug === "super_admin" || actor.permissions.includes(permission);
  const general = can("files.upload");
  const manager = can("work_orders.manage");
  const user = actor.userId;
  if (kind === "asset") {
    // canManageAssetDocuments: asset_documents.manage (Maintenance Manager), or
    // the earlier assets.manage + files.upload route.
    if (!canManageAssetDocuments(actor) || !await db.assets.findFirst({
      where: { id: parent, deleted_at: null }, select: { id: true },
    })) deny();
    return { bucket: "asset-files", folder: parent, entity: "asset", url: `/assets/${parent}` } as const;
  }
  // Service Contract / Warranty files (canManageServiceContracts). They are
  // stored in the asset folder of the private asset-files bucket, so
  // downloads keep the asset's check (assets.view + the asset).
  if (kind === "contract" || kind === "new-contract") {
    const contract = await db.service_contracts.findFirst({
      where: { id: parent, deleted_at: null, assets: { deleted_at: null } },
      select: { asset_id: true, created_by: true, client_submission_id: true, created_at: true },
    });
    if (!contract || !canManageServiceContracts(actor)) deny();
    if (kind === "new-contract") {
      if (contract.created_by !== user || contract.client_submission_id !== batch) deny();
      if (!isRecentCreation(contract.created_at)) expired();
    }
    return { bucket: "asset-files", folder: contract.asset_id, entity: "service_contract", url: `/assets/service-contracts?view=${parent}` } as const;
  }
  if (kind === "purchase") {
    if (!general || !(can("purchase_requests.manage") || can("finance.approve")) ||
        !["quotation", "invoice", "delivery_note"].includes(category) ||
        !await db.purchase_requests.findUnique({ where: { id: parent }, select: { id: true } })) deny();
    return { bucket: "purchase-files", folder: parent, entity: "purchase_request", url: `/purchase/requests/${parent}` } as const;
  }

  const visible = getWorkOrderVisibilityFilter(actor);
  if (kind === "materials" || kind === "new-materials") {
    const request = await db.parts_requests.findFirst({
      where: { id: parent, ...getPartsRequestVisibilityFilter(actor), work_orders: { deleted_at: null, ...visible } },
      select: { work_order_id: true, created_by: true, requested_by: true, client_submission_id: true, created_at: true },
    });
    if (!request) deny();
    const creator = manager || can("parts_requests.create");
    if (kind === "new-materials") {
      if (!creator || request.created_by !== user || request.client_submission_id !== batch) deny();
      if (!isRecentCreation(request.created_at)) expired();
    } else {
      const store = can("parts_requests.approve") || can("store.issue");
      if (!general || !(store || (creator && [request.created_by, request.requested_by].includes(user)))) deny();
    }
    return { bucket: "work-order-files", folder: request.work_order_id, entity: "parts_request", url: `/store/parts-requests/${parent}` } as const;
  }

  const job = await db.work_orders.findFirst({
    where: { id: parent, deleted_at: null, ...visible },
    select: { created_at: true, created_by: true, client_submission_id: true, status: true },
  });
  if (!job) deny();
  if (kind === "new-job") {
    if (!manager || job.created_by !== user || job.client_submission_id !== batch) deny();
    if (!isRecentCreation(job.created_at)) expired();
  } else if (kind === "receipt") {
    if (!canManageOfflineInventory(actor)) deny();
    const receipt = await db.offline_inventory_movements.findFirst({
      where: { id: batch, movement_type: "RECEIVED", created_by: user, related_work_order_id: parent },
      select: { created_at: true },
    });
    if (!receipt) deny();
    if (!isRecentCreation(receipt.created_at)) expired();
  } else {
    if (!general) deny();
    if (!manager && !(can("technician.jobs.update") && ["Assigned", "In Progress"].includes(job.status) &&
        await db.work_order_assignments.findFirst({ where: { technician_id: user, work_order_id: parent }, select: { id: true } }))) deny();
  }
  return { bucket: "work-order-files", folder: parent, entity: "work_order", url: `/maintenance/work-orders/${parent}` } as const;
}

function expired(): never {
  throw new UploadProblem("The 30-minute upload window has ended. Open the saved record or ask a manager for help.", 403);
}
