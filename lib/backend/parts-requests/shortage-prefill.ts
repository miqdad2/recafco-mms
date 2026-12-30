import "server-only";

import { getActiveRequest } from "@/lib/backend/parts-requests/correction";
import { prisma } from "@/lib/db/prisma";
import { buildBalanceKey, getMaterialUnitSetupByKey, getOfflineInventoryMaterialByKey } from "@/lib/store/offline-inventory-data";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";

// Request Materials for This Job opens with what the Job Card is short of. The
// user can still change it; the server reads units and conversion again when
// it saves, and the Manager approves the request.

export type ShortagePrefillRow = {
  description: string;
  key: string | null;
  partId: string | null;
  partNumber: string;
  ssRecCode: string;
  stockUnit: string;
  purchaseUnit: string;
  conversion: number | null;
  /** Whole purchase units that cover the shortage. */
  purchaseQty: number;
  available: number;
  shortage: number;
};

export async function getShortagePrefill(workOrderId: string): Promise<ShortagePrefillRow[]> {
  const short = (await getMaterialFulfillmentForWorkOrder(prisma, workOrderId)).filter((f) => f.shortage_qty > 1e-9);
  return Promise.all(
    short.map(async (f) => {
      const material = await getOfflineInventoryMaterialByKey(buildBalanceKey({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit }));
      const setup = material ? await getMaterialUnitSetupByKey(material.key) : { purchase_unit: null, conversion_quantity: null };
      const conversion = setup.purchase_unit ? setup.conversion_quantity : null;
      return {
        description: material?.display_name ?? f.description,
        key: material?.key ?? null,
        partId: material?.part_id ?? null,
        partNumber: material?.manual_part_number ?? f.part_number ?? "",
        ssRecCode: material?.ss_rec_code ?? "",
        stockUnit: material?.unit ?? f.unit,
        purchaseUnit: setup.purchase_unit ?? material?.unit ?? f.unit,
        conversion,
        purchaseQty: Math.ceil(f.shortage_qty / (conversion ?? 1) - 1e-9),
        available: f.available_now,
        shortage: f.shortage_qty,
      };
    })
  );
}

/** The Job Card's open request: a second one is never made while it is open. */
export const getOpenRequestForJobCard = (workOrderId: string) => getActiveRequest(prisma, workOrderId);
