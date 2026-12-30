import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";
import { buildBalanceKey } from "@/lib/store/offline-inventory-data";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";

// Inventory Control's own Issue and Receive forms can name a Job Card. These
// checks keep them in step with that Job Card's material list. Call both under
// the Job Card lock. A material that is not on the list is not affected.

type Identity = { part_id: string | null; manual_material_name: string | null; unit: string };

async function jobCardLine(tx: BackendTransaction, workOrderId: string, material: Identity) {
  const key = buildBalanceKey(material);
  const lines = await getMaterialFulfillmentForWorkOrder(tx, workOrderId);
  return lines.find((l) => buildBalanceKey({ part_id: l.part_id, manual_material_name: l.part_id ? null : l.description, unit: l.unit }) === key) ?? null;
}

/** Never issue more to a Job Card than its line still needs. */
export async function assertNotOverIssuing(tx: BackendTransaction, workOrderId: string, material: Identity, quantity: number) {
  const line = await jobCardLine(tx, workOrderId, material);
  if (!line || quantity <= line.remaining_qty + 1e-9) return;
  throw new AppError(
    line.remaining_qty <= 1e-9
      ? `"${line.description}" is already fully issued to this Job Card. To use more, first raise its quantity on Edit Job Card.`
      : `This Job Card needs only ${line.remaining_qty} ${line.unit} more of "${line.description}". To use more, first raise its quantity on Edit Job Card.`,
    { code: "VALIDATION_ERROR" }
  );
}

/** A delivery for a Job Card's missing material is recorded on its approved Materials Request, so it is counted once. */
export async function assertReceivedOnRequest(tx: BackendTransaction, workOrderId: string, material: Identity) {
  const line = await jobCardLine(tx, workOrderId, material);
  if (!line || line.remaining_qty <= 1e-9) return;
  throw new AppError(
    `"${line.description}" is still needed on this Job Card. Record the delivery on the Job Card's Materials Request (Receive Materials) after the Manager approves it.`,
    { code: "WORKFLOW_ERROR" }
  );
}
