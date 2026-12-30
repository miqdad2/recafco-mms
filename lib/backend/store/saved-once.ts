import "server-only";

import { createHash } from "node:crypto";

import { isSubmissionId } from "@/lib/backend/store/cost-estimates";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";

// A direct Issue or Receive form is saved once, whatever is retried: a second
// click, a second tab of the same form or a resend after a lost connection.
// Same protection as Correct Inventory: the form's submission id is the id of
// an audit row written in the transaction that saves the movement, so the
// primary key itself allows only one. A new form has a new id and is a separate
// transaction, even with the same material and quantity.

export type StockSubmission = { id: string; action: "offline_inventory.issue_saved" | "offline_inventory.receipt_saved"; actorId: string; fingerprint: string };

export const REFRESH_FORM_MESSAGE = "This page is out of date. Nothing was saved. Refresh the page and enter it again.";
export const FORM_ALREADY_SAVED_MESSAGE = "This form was already saved with different details. Check Stock Movements. To record another one, open a new form.";

export function readStockSubmission(formData: FormData, action: StockSubmission["action"], actorId: string): StockSubmission | null {
  const id = String(formData.get("submission_id") ?? "").trim().toLowerCase();
  if (!isSubmissionId(id)) return null;
  const fields = [...formData.entries()]
    // Not what is recorded: the id itself, files, the Add & Issue confirmation and Next.js' own fields.
    .filter(([k, v]) => typeof v === "string" && k !== "submission_id" && k !== "add_to_job_card" && !k.startsWith("$") && !k.startsWith("attachment_"))
    .map(([k, v]) => [k, String(v).trim()])
    .filter(([, v]) => v !== "")
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  return { id, action, actorId, fingerprint: createHash("sha256").update(JSON.stringify(fields)).digest("hex") };
}

/** First statement of the saving transaction. Returns the movement this form already saved, or null. */
export async function lockStockSubmission(tx: BackendTransaction, s: StockSubmission): Promise<string | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`stock-submission:${s.id}`}, 0))`;
  const done = await tx.audit_logs.findUnique({ where: { id: s.id } });
  if (!done) return null;
  const fingerprint = (done.metadata as { fingerprint?: unknown } | null)?.fingerprint;
  if (done.action !== s.action || done.actor_id !== s.actorId || fingerprint !== s.fingerprint || !done.entity_id) {
    throw new AppError(FORM_ALREADY_SAVED_MESSAGE, { code: "CONFLICT" });
  }
  return done.entity_id;
}

export async function recordStockSubmission(tx: BackendTransaction, s: StockSubmission, movementId: string, summary: string) {
  await tx.audit_logs.create({
    data: { id: s.id, actor_id: s.actorId, action: s.action, entity_type: "offline_inventory_movement", entity_id: movementId, summary: summary.slice(0, 500), metadata: { fingerprint: s.fingerprint } },
  });
}
