import "server-only";

import { prisma } from "@/lib/db/prisma";
import { ASSET_DOCUMENT_EVENT_KEYS } from "@/lib/backend/assets/documents";
import { VEHICLE_CATEGORIES } from "@/lib/assets/categories";
import {
  daysBetweenKeys,
  DOCUMENT_CATEGORY_RULES,
  dueReminderKey,
  isDocumentCategory,
  kuwaitDateKey,
  reminderText,
  storedDateKey,
} from "@/lib/assets/document-rules";
import { notifyByEvent } from "@/lib/notifications/service";
import { isInAppEnabled } from "@/lib/notifications/preferences";
import { resolveRecipientsForEvent } from "@/lib/notifications/recipients";

// Asset expiry reminders (migration 20261225000000).
//
// Subjects:
//   asset_registration / asset_insurance — every vehicle (VEHICLE_CATEGORIES)
//     and every asset with a current registration / insurance document, by the
//     AUTHORITATIVE asset date (assets.registration_expiry_date /
//     insurance_expiry_date), whether or not a document was uploaded.
//   asset_document — each current version of the other expiry-tracked types
//     (inspection, permit, certificate, other) by its own expiry date.
// Superseded versions are never read, so they never get reminders.
//
// Schedule (Kuwait calendar days): 30, 15, 7, 1 days before, on the day, and
// once a week while expired. Only the most recent threshold reached is due
// (dueReminderKey), so a missed run sends one current reminder, not a backlog.
//
// Exactly once: the reminder row (unique subject + expiry date + key) is
// inserted first; only the runner whose INSERT wins sends it. A row left
// "pending" (crash between insert and send) or "failed" (the notification
// service could not deliver to anyone who should get it) is re-claimed
// atomically after STALE_PENDING_MS by a later run, at most MAX_ATTEMPTS
// times, only while it still applies. Several processes may run this safely.

type Db = typeof prisma;
const STALE_PENDING_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RECIPIENT_ROLES = ["maintenance_manager"] as const;

type Subject = {
  subjectType: "asset_registration" | "asset_insurance" | "asset_document";
  subjectId: string;
  assetId: string;
  assetLabel: string;
  documentLabel: string;
  expiryKey: string;
};

export type ReminderRunSummary = {
  kuwaitDate: string;
  subjectsChecked: number;
  due: number;
  created: number;
  resent: number;
  sent: number;
  noRecipients: number;
  // Delivery failed; retried by a later check (at most MAX_ATTEMPTS).
  failed: number;
};

function assetLabel(a: { asset_code: string; asset_name: string; plate_number: string | null }) {
  return `${a.asset_name}${a.plate_number ? ` (${a.plate_number})` : ""} — ${a.asset_code}`;
}

async function loadSubjects(db: Db): Promise<Subject[]> {
  const [assets, documents, remindersOff] = await Promise.all([
    db.assets.findMany({
      where: {
        deleted_at: null,
        OR: [
          { category: { in: [...VEHICLE_CATEGORIES] } },
          { asset_documents: { some: { superseded_at: null, document_category: { in: ["vehicle_registration", "vehicle_insurance"] } } } },
        ],
        AND: [{ OR: [{ registration_expiry_date: { not: null } }, { insurance_expiry_date: { not: null } }] }],
      },
      select: { id: true, asset_code: true, asset_name: true, plate_number: true, registration_expiry_date: true, insurance_expiry_date: true },
    }),
    db.asset_documents.findMany({
      where: {
        superseded_at: null,
        reminders_enabled: true,
        expiry_date: { not: null },
        document_category: { in: ["inspection_certificate", "operating_permit", "equipment_certificate", "other"] },
        assets: { deleted_at: null },
      },
      select: {
        id: true, asset_id: true, document_category: true, document_name: true, expiry_date: true,
        assets: { select: { asset_code: true, asset_name: true, plate_number: true } },
      },
    }),
    // A current registration / insurance document with reminders turned off
    // silences that asset date's reminders.
    db.asset_documents.findMany({
      where: { superseded_at: null, reminders_enabled: false, document_category: { in: ["vehicle_registration", "vehicle_insurance"] } },
      select: { asset_id: true, document_category: true },
    }),
  ]);
  const off = new Set(remindersOff.map((r) => `${r.asset_id}:${r.document_category}`));
  const subjects: Subject[] = [];
  for (const a of assets) {
    if (a.registration_expiry_date && !off.has(`${a.id}:vehicle_registration`)) {
      subjects.push({ subjectType: "asset_registration", subjectId: a.id, assetId: a.id, assetLabel: assetLabel(a), documentLabel: "Vehicle registration (Daftar)", expiryKey: storedDateKey(a.registration_expiry_date) });
    }
    if (a.insurance_expiry_date && !off.has(`${a.id}:vehicle_insurance`)) {
      subjects.push({ subjectType: "asset_insurance", subjectId: a.id, assetId: a.id, assetLabel: assetLabel(a), documentLabel: "Vehicle insurance", expiryKey: storedDateKey(a.insurance_expiry_date) });
    }
  }
  for (const d of documents) {
    const category = isDocumentCategory(d.document_category) ? d.document_category : "other";
    subjects.push({
      subjectType: "asset_document", subjectId: d.id, assetId: d.asset_id, assetLabel: assetLabel(d.assets),
      documentLabel: d.document_name ?? DOCUMENT_CATEGORY_RULES[category].label, expiryKey: storedDateKey(d.expiry_date!),
    });
  }
  return subjects;
}

async function send(db: Db, row: { id: string; reminder_key: string; days_remaining: number }, subject: Pick<Subject, "subjectType" | "subjectId" | "assetId" | "assetLabel" | "documentLabel" | "expiryKey">) {
  const expired = row.days_remaining < 0;
  const created = await notifyByEvent({
    eventKey: ASSET_DOCUMENT_EVENT_KEYS[subject.subjectType],
    entityType: subject.subjectType === "asset_document" ? "asset_document" : "asset",
    entityId: subject.subjectId,
    recipientRoles: [...RECIPIENT_ROLES],
    category: "Assets",
    priority: expired || row.days_remaining <= 7 ? "high" : "normal",
    title: `${subject.documentLabel} ${expired ? "expired" : row.days_remaining === 0 ? "expires today" : "expiring soon"}`,
    message: `${subject.documentLabel} for ${subject.assetLabel} ${reminderText(row.days_remaining)} (${subject.expiryKey}).${expired ? " Renew it in the asset's Documents tab." : ""}`,
    actionUrl: `/assets/${subject.assetId}?tab=documents`,
    actionLabel: "Open documents",
    metadata: {
      asset_id: subject.assetId,
      subject_type: subject.subjectType,
      expiry_date: subject.expiryKey,
      reminder_key: row.reminder_key,
      days_remaining: String(row.days_remaining),
    },
  });
  const eventKey = ASSET_DOCUMENT_EVENT_KEYS[subject.subjectType];
  // sendNotification reports each recipient: { ok: true, id } or { ok: false } on a failed insert.
  let count = Array.isArray(created) ? created.filter((r) => (r as { ok?: boolean } | null)?.ok === true).length : 0;
  let status: "sent" | "no_recipients" | "failed" = "sent";
  if (count === 0) {
    // notifyByEvent never throws: tell "nobody to tell" from a failed delivery.
    const existing = await db.notifications.count({
      where: { event_key: eventKey, entity_id: subject.subjectId, metadata: { path: ["reminder_key"], equals: row.reminder_key }, AND: [{ metadata: { path: ["expiry_date"], equals: subject.expiryKey } }] },
    });
    if (existing > 0) {
      count = existing; // already delivered (e.g. the duplicate guard skipped a repeat)
    } else {
      const event = await db.notification_events.findUnique({ where: { event_key: eventKey }, select: { is_enabled: true } });
      const recipients = event && event.is_enabled === false ? [] : await resolveRecipientsForEvent(eventKey, { recipientRoles: [...RECIPIENT_ROLES] });
      let reachable = 0;
      for (const r of recipients) if (r.userId && (await isInAppEnabled(r.userId, eventKey, false, false))) reachable += 1;
      status = reachable > 0 ? "failed" : "no_recipients";
    }
  }
  await db.asset_expiry_reminders.update({
    where: { id: row.id },
    data: { status, recipients_count: count, attempts: { increment: 1 }, updated_at: new Date() },
  });
  return status === "failed" ? -1 : count;
}

/** One reminder check. Safe to call often and from several processes. */
export async function runAssetExpiryReminders(opts: { now?: Date; db?: Db } = {}): Promise<ReminderRunSummary> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const todayKey = kuwaitDateKey(now);
  const summary: ReminderRunSummary = { kuwaitDate: todayKey, subjectsChecked: 0, due: 0, created: 0, resent: 0, sent: 0, noRecipients: 0, failed: 0 };

  const subjects = await loadSubjects(db);
  summary.subjectsChecked = subjects.length;
  const bySubject = new Map(subjects.map((s) => [`${s.subjectType}:${s.subjectId}:${s.expiryKey}`, s]));

  for (const s of subjects) {
    const days = daysBetweenKeys(todayKey, s.expiryKey);
    const key = dueReminderKey(days);
    if (!key) continue;
    summary.due += 1;
    // The unique key decides who sends: only a new row is ours.
    const inserted = await db.$queryRaw<Array<{ id: string }>>`
      INSERT INTO asset_expiry_reminders (subject_type, subject_id, asset_id, expiry_date, reminder_key, days_remaining, kuwait_date)
      VALUES (${s.subjectType}, ${s.subjectId}::uuid, ${s.assetId}::uuid, ${s.expiryKey}::date, ${key}, ${days}, ${todayKey}::date)
      ON CONFLICT ON CONSTRAINT asset_expiry_reminders_once DO NOTHING
      RETURNING id`;
    if (!inserted[0]) continue;
    summary.created += 1;
    const count = await send(db, { id: inserted[0].id, reminder_key: key, days_remaining: days }, s);
    if (count > 0) summary.sent += 1;
    else if (count < 0) summary.failed += 1;
    else summary.noRecipients += 1;
  }

  // Recovery: a reminder saved but never sent (the process stopped between
  // the two steps). Claimed atomically on the DATABASE clock (the claim moves
  // updated_at to now(), so a second runner cannot match it), and re-sent
  // only while it still applies (same expiry date, not resolved).
  const stale = await db.$queryRaw<Array<{ id: string; subject_type: string; subject_id: string; expiry_date: Date; reminder_key: string; days_remaining: number }>>`
    UPDATE asset_expiry_reminders SET updated_at = now()
    WHERE status IN ('pending', 'failed') AND attempts < ${MAX_ATTEMPTS} AND resolved_at IS NULL
      AND updated_at < now() - make_interval(secs => ${STALE_PENDING_MS / 1000})
    RETURNING id, subject_type, subject_id, expiry_date, reminder_key, days_remaining`;
  for (const r of stale) {
    const subject = bySubject.get(`${r.subject_type}:${r.subject_id}:${storedDateKey(r.expiry_date)}`);
    if (!subject) {
      // The expiry changed or the document was superseded: no longer applies.
      await db.asset_expiry_reminders.update({ where: { id: r.id }, data: { resolved_at: now, updated_at: now } });
      continue;
    }
    summary.resent += 1;
    const days = daysBetweenKeys(todayKey, subject.expiryKey);
    const count = await send(db, { id: r.id, reminder_key: r.reminder_key, days_remaining: days }, subject);
    if (count > 0) summary.sent += 1;
    else if (count < 0) summary.failed += 1;
    else summary.noRecipients += 1;
  }
  return summary;
}
