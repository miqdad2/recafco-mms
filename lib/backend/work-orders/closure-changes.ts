import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import type { prisma } from "@/lib/db/prisma";
import { REQUEST_CHANGED_ACTION, REQUEST_CORRECTED_ACTION, REQUEST_RETURNED_ACTION, shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { readJobCardEditChanges } from "@/lib/work-orders/job-card-edit";

// Closure Review of a corrected Job Card: the Manager's previous return
// remarks and what changed since the submission they returned. Built only
// from saved history rows; money is listed for cost viewers only.

type DbClient = typeof prisma | BackendTransaction;
type Area = "Materials" | "Job details" | "Workers and time" | "Attachments" | "Request";

export type ClosureChange = { area: Area; text: string; byName: string | null; at: string };
export type ClosureResubmission = {
  returnRemarks: string | null;
  returnedByName: string | null;
  returnedAt: string;
  previousRequestedAt: string | null;
  changes: ClosureChange[];
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : []);
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const amount = (v: unknown) => text(Number(v));
const line = (l: Record<string, unknown>) => `${text(l.description)} — ${amount(l.quantity_required ?? l.quantity)} ${text(l.unit_of_measure ?? l.unit)}`;

/** Workers and time: the stored summary is already plain words without money. */
const TIME_ACTIONS = [
  "work_order.manual_time_recorded", "work_order.manual_time_changed", "work_order.time_correction_recorded", "work_order.worker_hours_adjusted",
  "work_order.work_session_started", "work_order.work_session_paused", "work_order.work_session_stopped", "work_order.work_session_manual_entry",
  "work_order.work_session_edited", "work_order.work_session_cancelled", "work_order.assignment_updated",
];

function editTexts(metadata: unknown, showPrices: boolean): Array<{ area: Area; text: string }> {
  const m = obj(metadata);
  const out: Array<{ area: Area; text: string }> = [];
  const add = (area: Area, value: string) => out.push({ area, text: value });
  for (const c of readJobCardEditChanges(metadata)) add("Job details", `${c.label}: ${c.from || "empty"} → ${c.to || "empty"}`);
  const inv = obj(m.inventoryMaterials);
  for (const a of Array.isArray(inv.added) ? inv.added : []) add("Materials", `Added from Inventory: ${text(a)}`);
  for (const u of list(inv.updated)) {
    if (Array.isArray(u.quantity)) add("Materials", `${text(u.description)}: quantity ${amount(u.quantity[0])} → ${amount(u.quantity[1])}`);
    if (showPrices && Array.isArray(u.price)) add("Materials", `${text(u.description)}: unit price ${u.price[0] ?? "none"} → ${u.price[1] ?? "none"}`);
    if (u.notes) add("Materials", `${text(u.description)}: notes changed`);
  }
  for (const r of Array.isArray(inv.removed) ? inv.removed : []) add("Materials", `Removed: ${text(r)}`);
  const man = obj(m.manualRequirements);
  const kind = (l: Record<string, unknown>) => (["JOB", "SERVICE"].includes(text(l.unit_of_measure ?? l.unit)) ? "outside service" : "manual material");
  for (const a of list(man.added)) add("Materials", `Added ${kind(a)}: ${line(a)}`);
  for (const u of list(man.updated)) add("Materials", `Changed ${kind(obj(u.after))}: ${line(obj(u.before))} → ${line(obj(u.after))}`);
  for (const r of list(man.removed)) add("Materials", `Removed ${kind(r)}: ${line(r)}`);
  if (Array.isArray(m.manualPrices) && m.manualPrices.length && showPrices) add("Materials", "Manual material prices changed");
  return out;
}

export async function getClosureResubmission(db: DbClient, workOrderId: string, showPrices: boolean): Promise<ClosureResubmission | null> {
  const decisions = await db.approvals.findMany({
    where: { work_order_id: workOrderId, status: { in: ["Closure Requested", "Closure Returned"] } },
    orderBy: { decided_at: "desc" },
    select: { status: true, comments: true, decided_at: true, decided_by: true },
  });
  const returnedIndex = decisions.findIndex((d) => d.status === "Closure Returned");
  if (returnedIndex <= 0) return null; // never returned, or not submitted again yet
  const returned = decisions[returnedIndex];
  const previous = decisions.slice(returnedIndex + 1).find((d) => d.status === "Closure Requested") ?? null;
  const since = previous?.decided_at ?? returned.decided_at;

  const requests = await db.parts_requests.findMany({ where: { work_order_id: workOrderId }, select: { id: true, parts_request_number: true } });
  const requestNumber = new Map(requests.map((r) => [r.id, r.parts_request_number]));
  const requestIds = requests.map((r) => r.id);
  const [logs, movements, attachments, confirmations] = await Promise.all([
    db.audit_logs.findMany({
      where: {
        created_at: { gt: since },
        OR: [
          { entity_type: "work_order", entity_id: workOrderId, action: { in: ["work_order.update", "file.deleted", ...TIME_ACTIONS] } },
          ...(requestIds.length
            ? [{ entity_type: "parts_request", entity_id: { in: requestIds }, action: { in: [REQUEST_RETURNED_ACTION, REQUEST_CORRECTED_ACTION, REQUEST_CHANGED_ACTION, "parts_request.approve"] } }]
            : []),
        ],
      },
      orderBy: { created_at: "asc" },
      select: { action: true, actor_id: true, created_at: true, summary: true, metadata: true, entity_id: true },
    }),
    db.offline_inventory_movements.findMany({
      where: {
        deleted_at: null,
        created_at: { gt: since },
        OR: [{ related_work_order_id: workOrderId }, ...(requestIds.length ? [{ parts_request_id: { in: requestIds } }] : [])],
      },
      select: { movement_type: true, quantity: true, unit: true, manual_material_name: true, part_id: true, created_by: true, created_at: true },
    }),
    db.work_order_attachments.findMany({ where: { work_order_id: workOrderId, created_at: { gt: since } }, select: { file_name: true, uploaded_by: true, created_at: true } }),
    db.jobCardRequirementConfirmation.findMany({
      where: { work_order_id: workOrderId, confirmed_at: { gt: since }, superseded_at: null },
      select: { requirement: true, confirmed_by: true, confirmed_at: true },
    }),
  ]);
  const partIds = movements.flatMap((m) => (m.part_id ? [m.part_id] : []));
  const [people, parts] = await Promise.all([
    db.profiles.findMany({
      where: {
        id: {
          in: [...new Set([returned.decided_by, ...logs.map((l) => l.actor_id), ...movements.map((m) => m.created_by), ...attachments.map((a) => a.uploaded_by), ...confirmations.map((c) => c.confirmed_by)])].filter(
            (id): id is string => Boolean(id)
          ),
        },
      },
      select: { id: true, full_name: true },
    }),
    partIds.length ? db.parts.findMany({ where: { id: { in: partIds } }, select: { id: true, part_name: true } }) : Promise.resolve([]),
  ]);
  const name = (id: string | null) => (id ? people.find((p) => p.id === id)?.full_name ?? null : null);
  const partName = new Map(parts.map((p) => [p.id, p.part_name]));

  const changes: ClosureChange[] = [];
  const push = (area: Area, value: string, by: string | null, at: Date) => changes.push({ area, text: value, byName: name(by), at: at.toISOString() });
  for (const log of logs) {
    const request = `Request ${shortRequestNumber(log.entity_id ? requestNumber.get(log.entity_id) : null)}`;
    if (log.action === "work_order.update") for (const e of editTexts(log.metadata, showPrices)) push(e.area, e.text, log.actor_id, log.created_at);
    else if (log.action === "file.deleted") push("Attachments", `Removed file ${text(obj(log.metadata).fileName ?? obj(log.metadata).file_name)}`.trim(), log.actor_id, log.created_at);
    else if (log.action === REQUEST_RETURNED_ACTION) push("Request", `${request} returned for correction: ${text(obj(log.metadata).reason)}`, log.actor_id, log.created_at);
    else if (log.action === REQUEST_CORRECTED_ACTION) push("Request", `${request} corrected`, log.actor_id, log.created_at);
    else if (log.action === REQUEST_CHANGED_ACTION) push("Request", `${request} changed with the Job Card`, log.actor_id, log.created_at);
    else if (log.action === "parts_request.approve") push("Request", `${request} approved`, log.actor_id, log.created_at);
    else push("Workers and time", log.summary ?? "Worker details changed", log.actor_id, log.created_at);
  }
  for (const m of movements) {
    const what = `${m.manual_material_name ?? (m.part_id ? partName.get(m.part_id) : null) ?? "Material"} — ${Number(m.quantity)} ${m.unit}`;
    if (m.movement_type === "ISSUED") push("Materials", `Issued from stock: ${what}`, m.created_by, m.created_at);
    else if (m.movement_type === "RECEIVED") push("Materials", `Received into stock: ${what}`, m.created_by, m.created_at);
  }
  for (const a of attachments) push("Attachments", `Added file ${a.file_name}`, a.uploaded_by, a.created_at);
  for (const c of confirmations) push(c.requirement === "workers" ? "Workers and time" : "Materials", `Confirmed: No ${c.requirement === "workers" ? "Workers" : "Materials"} Required`, c.confirmed_by, c.confirmed_at);
  changes.sort((a, b) => a.at.localeCompare(b.at));

  return {
    returnRemarks: returned.comments,
    returnedByName: name(returned.decided_by),
    returnedAt: returned.decided_at.toISOString(),
    previousRequestedAt: previous?.decided_at.toISOString() ?? null,
    changes,
  };
}
