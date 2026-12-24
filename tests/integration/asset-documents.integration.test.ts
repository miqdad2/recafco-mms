// Asset Document Renewal and expiry reminders against a REAL, DISPOSABLE
// database (recafco_assetdocs_test, migration 20261225000000) with isolated
// file storage (MMS_UPLOAD_TEST_DIR). Uses the real upload pipeline
// (independentUpload: staging, content check, transaction, file cleanup).
// Refuses to run unless DATABASE_URL names a database ending in "_test".
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
if (!dbName.endsWith("_test")) {
  throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
}
const STORAGE = `unit4-${randomUUID()}`;
process.env.MMS_UPLOAD_TEST_DIR = STORAGE;
process.env.MMS_EXPIRY_REMINDERS = "off";

const { prisma } = await import("@/lib/db/prisma");
const { independentUpload } = await import("@/lib/files/independent-upload");
const { uploadDestination } = await import("@/lib/files/upload-access");
const { UploadProblem } = await import("@/lib/files/upload-contract");
const { resolveUploadPath } = await import("@/lib/files/local-storage");
const docs = await import("@/lib/backend/assets/documents");
const { runAssetExpiryReminders } = await import("@/lib/backend/assets/expiry-reminders");
const { kuwaitDateKey } = await import("@/lib/assets/document-rules");
const { canManageAssetDocuments } = await import("@/lib/security/permissions");

type Ctx = Parameters<typeof uploadDestination>[1];
const RUN = `ADR-${Date.now()}`;
const assetIds: string[] = [];

async function contextFor(slug: string): Promise<Ctx | null> {
  const profile = await prisma.profiles.findFirst({ where: { is_active: true, roles: { slug } }, include: { roles: { include: { role_permissions: { include: { permissions: true } } } } } });
  if (!profile) return null;
  return {
    userId: profile.id,
    profile: { id: profile.id, full_name: profile.full_name, can_view_costs: false, is_active: true },
    role: { id: profile.roles!.id, name: profile.roles!.name, slug: profile.roles!.slug },
    permissions: profile.roles!.role_permissions.map((r) => r.permissions.key),
    overrides: [],
  } as unknown as Ctx;
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const day = (offset: number, from = new Date()) => kuwaitDateKey(new Date(from.getTime() + offset * 86_400_000));

async function vehicle(over: { registration?: string | null; insurance?: string | null; category?: string } = {}) {
  const a = await prisma.assets.create({
    data: {
      asset_code: `${RUN}-${assetIds.length}`, asset_name: `${RUN} Pickup ${assetIds.length}`, category: over.category ?? "Pickup", plate_number: `${assetIds.length}-${RUN.slice(-5)}`,
      registration_expiry_date: over.registration ? new Date(`${over.registration}T00:00:00Z`) : null,
      insurance_expiry_date: over.insurance ? new Date(`${over.insurance}T00:00:00Z`) : null,
    },
  });
  assetIds.push(a.id);
  return a;
}

type Doc = { category: string; name?: string; number?: string; renewalDate?: string; expiryDate?: string; noExpiry?: boolean; remindersEnabled?: boolean; notes?: string; renewsDocumentId?: string | null };
async function upload(actor: Ctx, assetId: string, doc: Doc, opts: { id?: string; body?: Buffer } = {}) {
  const body = opts.body ?? PDF;
  const input = {
    id: opts.id ?? randomUUID(), batch: randomUUID(), parent: assetId, kind: "asset" as const, name: "daftar.pdf", category: doc.category, remarks: "",
    assetDocument: { name: "", number: "", renewalDate: "", expiryDate: "", noExpiry: false, remindersEnabled: true, notes: "", renewsDocumentId: null, ...doc } as never,
  };
  const request = new Request("http://localhost/api/attachments", { method: "POST", body, headers: { "content-type": "application/pdf", "content-length": String(body.length) }, duplex: "half" } as RequestInit);
  return independentUpload(request, actor, input);
}
async function current(assetId: string, category: string) {
  return prisma.asset_documents.findFirst({ where: { asset_id: assetId, document_category: category, superseded_at: null } });
}
async function regDate(assetId: string) {
  const a = await prisma.assets.findUniqueOrThrow({ where: { id: assetId }, select: { registration_expiry_date: true, insurance_expiry_date: true } });
  return { reg: a.registration_expiry_date?.toISOString().slice(0, 10) ?? null, ins: a.insurance_expiry_date?.toISOString().slice(0, 10) ?? null };
}
const problem = (status: number, re?: RegExp) => (e: unknown) => e instanceof UploadProblem && e.status === status && (!re || re.test(e.message));

after(async () => {
  if (assetIds.length) {
    await prisma.asset_expiry_reminders.deleteMany({ where: { asset_id: { in: assetIds } } });
    const docIds = (await prisma.asset_documents.findMany({ where: { asset_id: { in: assetIds } }, select: { id: true } })).map((d) => d.id);
    await prisma.notifications.deleteMany({ where: { entity_id: { in: [...assetIds, ...docIds] } } });
    await prisma.audit_logs.deleteMany({ where: { entity_id: { in: assetIds } } });
    await prisma.attachment_uploads.deleteMany({ where: { parent_id: { in: assetIds } } });
    await prisma.asset_documents.updateMany({ where: { asset_id: { in: assetIds } }, data: { superseded_by_document_id: null } });
    await prisma.asset_documents.deleteMany({ where: { asset_id: { in: assetIds } } });
    await prisma.assets.deleteMany({ where: { id: { in: assetIds } } });
  }
  rmSync(path.join(process.cwd(), "playwright", ".cache", STORAGE), { recursive: true, force: true });
  await prisma.$disconnect();
});

describe("Asset Document Renewal (disposable DB)", () => {
  let manager: Ctx;
  let dataEntry: Ctx;
  let supervisor: Ctx | null;
  let technician: Ctx | null;
  let admin: Ctx;

  before(async () => {
    manager = (await contextFor("maintenance_manager"))!;
    dataEntry = (await contextFor("maintenance_data_entry"))!;
    admin = (await contextFor("super_admin"))!;
    supervisor = await contextFor("maintenance_supervisor");
    technician = await contextFor("technician");
    assert.ok(manager && dataEntry && admin);
  });


  it("permissions: Manager may upload asset documents; Data Entry, Supervisor and Technician may not (server check)", async () => {
    const a = await vehicle();
    const req = { id: randomUUID(), batch: randomUUID(), parent: a.id, kind: "asset" as const, name: "x.pdf", category: "Other Document", remarks: "" };
    assert.equal(canManageAssetDocuments(manager), true);
    assert.equal((await uploadDestination(prisma as never, manager, req)).folder, a.id);
    for (const actor of [dataEntry, supervisor, technician]) {
      if (!actor) continue;
      assert.equal(canManageAssetDocuments(actor), false, actor.role!.slug);
      await assert.rejects(uploadDestination(prisma as never, actor, req), problem(403), actor.role!.slug);
      await assert.rejects(upload(actor, a.id, { category: "vehicle_registration", expiryDate: day(300) }), problem(403), actor.role!.slug);
    }
    assert.equal(manager.permissions.includes("files.upload" as never), false, "no general upload permission was granted");
    assert.equal(await prisma.asset_documents.count({ where: { asset_id: a.id } }), 0);
  });

  it("initial Daftar upload sets the vehicle's registration expiry; insurance never touches it", async () => {
    const a = await vehicle({ registration: day(-10) });
    await upload(manager, a.id, { category: "vehicle_registration", number: "DFT-1", renewalDate: day(-1), expiryDate: day(364) });
    const d = (await current(a.id, "vehicle_registration"))!;
    assert.equal(d.document_number, "DFT-1");
    assert.equal(d.version_group_id, d.id);
    assert.equal((await regDate(a.id)).reg, day(364), "authoritative date updated");
    await upload(manager, a.id, { category: "vehicle_insurance", expiryDate: day(100) });
    assert.deepEqual(await regDate(a.id), { reg: day(364), ins: day(100) }, "insurance sets only the insurance date");
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: a.id, action: "asset.document_uploaded", metadata: { path: ["document_category"], equals: "vehicle_registration" } } });
    const m = audit.metadata as Record<string, unknown>;
    assert.equal(m.asset_field_before, day(-10));
    assert.equal(m.asset_field_after, day(364));
    assert.equal(audit.actor_id, manager.userId);
    // The stored file exists in isolated storage.
    assert.ok(existsSync(resolveUploadPath("asset-files", d.file_path)));
  });

  it("validation: missing Daftar expiry, expiry before renewal, future renewal — refused before saving", async () => {
    const a = await vehicle({ registration: day(20) });
    await assert.rejects(upload(manager, a.id, { category: "vehicle_registration" }), problem(400, /expiry date shown on the registration/));
    await assert.rejects(upload(manager, a.id, { category: "vehicle_registration", renewalDate: day(-1), expiryDate: day(-5) }), problem(400, /earlier than the renewal date/));
    await assert.rejects(upload(manager, a.id, { category: "vehicle_registration", renewalDate: day(3), expiryDate: day(300) }), problem(400, /future/));
    assert.equal(await prisma.asset_documents.count({ where: { asset_id: a.id } }), 0);
    assert.equal((await regDate(a.id)).reg, day(20), "unchanged");
  });

  it("photos and documents without expiry; a second current Daftar is refused (use Renew)", async () => {
    const a = await vehicle();
    await upload(manager, a.id, { category: "photo", noExpiry: true });
    await upload(manager, a.id, { category: "equipment_certificate", name: "Crane load test", noExpiry: true });
    const cert = (await current(a.id, "equipment_certificate"))!;
    assert.equal(cert.no_expiry, true);
    assert.equal(cert.expiry_date, null);
    await upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(200) });
    await assert.rejects(upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(400) }), problem(409, /Use Renew Document/));
    assert.equal((await regDate(a.id)).reg, day(200));
  });

  it("renewal: previous kept and superseded, new current, asset date updated, history kept, old reminders resolved", async () => {
    const a = await vehicle({ registration: day(-3) });
    await upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(-3), renewalDate: day(-368) });
    const old = (await current(a.id, "vehicle_registration"))!;
    const before = await runAssetExpiryReminders();
    assert.ok(before.created >= 1);
    const oldReminder = await prisma.asset_expiry_reminders.findFirstOrThrow({ where: { subject_type: "asset_registration", subject_id: a.id } });
    assert.equal(oldReminder.reminder_key, "expired_week_0");
    const oldNotes = await prisma.notifications.count({ where: { event_key: "asset.registration_expiry", entity_id: a.id, archived_at: null } });
    assert.ok(oldNotes >= 1, "the Manager was notified");

    await upload(manager, a.id, { category: "vehicle_registration", renewalDate: day(0), expiryDate: day(365), renewsDocumentId: old.id });
    const renewed = (await current(a.id, "vehicle_registration"))!;
    const prev = await prisma.asset_documents.findUniqueOrThrow({ where: { id: old.id } });
    assert.ok(prev.superseded_at, "previous superseded, not deleted");
    assert.equal(prev.superseded_by, manager.userId);
    assert.equal(prev.superseded_by_document_id, renewed.id);
    assert.equal(renewed.version_group_id, old.id);
    assert.ok(existsSync(resolveUploadPath("asset-files", prev.file_path)), "previous file still stored");
    assert.equal((await regDate(a.id)).reg, day(365));
    assert.ok((await prisma.asset_expiry_reminders.findUniqueOrThrow({ where: { id: oldReminder.id } })).resolved_at, "old reminder resolved");
    assert.equal(await prisma.notifications.count({ where: { event_key: "asset.registration_expiry", entity_id: a.id, archived_at: null } }), 0, "old reminder notifications archived");
    assert.ok(await prisma.notifications.count({ where: { event_key: "asset.registration_expiry", entity_id: a.id } }) >= 1, "delivery history kept");
    const list = await docs.getAssetDocuments(prisma, a.id);
    assert.equal(list.current.filter((r) => r.row.category === "vehicle_registration").length, 1);
    assert.equal(list.history.filter((r) => r.row.versionGroupId === old.id).length, 2);
    assert.equal(list.current[0].row.versionCount, 2);
    // The renewed period gets no reminder today (365 days away).
    const afterRun = await runAssetExpiryReminders();
    assert.equal(await prisma.asset_expiry_reminders.count({ where: { subject_type: "asset_registration", subject_id: a.id, resolved_at: null } }), 0);
    assert.ok(afterRun.subjectsChecked > 0);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: a.id, action: "asset.document_renewed" } });
    assert.equal((audit.metadata as Record<string, unknown>).previous_expiry_date, day(-3));
  });

  it("stale renewal and concurrent renewals: exactly one current version", async () => {
    const a = await vehicle();
    await upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(10) });
    const old = (await current(a.id, "vehicle_registration"))!;
    const results = await Promise.allSettled([
      upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(375), renewsDocumentId: old.id }),
      upload(admin, a.id, { category: "vehicle_registration", expiryDate: day(380), renewsDocumentId: old.id }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results.map((r) => r.status === "rejected" ? String(r.reason?.message) : "ok")));
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.ok(problem(409, /already renewed/)(rejected.reason));
    assert.equal(await prisma.asset_documents.count({ where: { asset_id: a.id, document_category: "vehicle_registration", superseded_at: null } }), 1);
    assert.ok([day(375), day(380)].includes((await regDate(a.id)).reg!));
    const files = await prisma.asset_documents.count({ where: { asset_id: a.id } });
    assert.equal(files, 2, "the losing upload left no row");
  });

  it("a failed save changes no asset date and removes the stored file", async () => {
    const a = await vehicle({ registration: day(50) });
    await upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(50) });
    const cur = (await current(a.id, "vehicle_registration"))!;
    const storageDir = path.join(process.cwd(), "playwright", ".cache", STORAGE, "asset-files", a.id);
    const filesBefore = (await import("node:fs")).readdirSync(storageDir).length;
    // Renewing with a different type fails inside the transaction, after the file was written.
    await assert.rejects(upload(manager, a.id, { category: "vehicle_insurance", expiryDate: day(400), renewsDocumentId: cur.id }), problem(400, /keeps the same document type/));
    assert.equal((await regDate(a.id)).reg, day(50));
    assert.equal((await regDate(a.id)).ins, null);
    assert.equal((await import("node:fs")).readdirSync(storageDir).length, filesBefore, "no orphan file left");
    assert.equal(await prisma.asset_documents.count({ where: { asset_id: a.id } }), 1);
  });

  it("older uploads (no details) still show, and can be renewed into a tracked document", async () => {
    const a = await vehicle({ registration: day(5) });
    const legacy = await prisma.asset_documents.create({ data: { asset_id: a.id, document_type: "Registration", file_name: "old.pdf", file_path: `${a.id}/old.pdf` } });
    const list = await docs.getAssetDocuments(prisma, a.id);
    assert.equal(list.current[0].row.legacy, true);
    assert.equal(list.current[0].row.category, "vehicle_registration");
    assert.equal(list.current[0].row.expiryDate, null, "no invented expiry");
    await upload(manager, a.id, { category: "vehicle_registration", expiryDate: day(370), renewsDocumentId: legacy.id });
    const l2 = await prisma.asset_documents.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.ok(l2.superseded_at);
    assert.equal(l2.version_group_id, legacy.id);
    assert.equal((await regDate(a.id)).reg, day(370));
  });

  it("Edit Asset cannot change a date managed by a current document; without one it can", async () => {
    const managed = await vehicle();
    await upload(manager, managed.id, { category: "vehicle_registration", expiryDate: day(90) });
    assert.equal(await docs.documentManagedExpiryProblem(prisma, managed.id, { registration_expiry_date: new Date(`${day(10)}T00:00:00Z`) }), docs.DOCUMENT_MANAGED_EXPIRY_MESSAGE);
    assert.equal(await docs.documentManagedExpiryProblem(prisma, managed.id, { registration_expiry_date: new Date(`${day(90)}T00:00:00Z`) }), null, "unchanged passes");
    assert.equal(await docs.documentManagedExpiryProblem(prisma, managed.id, { insurance_expiry_date: new Date(`${day(10)}T00:00:00Z`) }), null, "insurance has no current document");
    const plain = await vehicle({ registration: day(30) });
    assert.equal(await docs.documentManagedExpiryProblem(prisma, plain.id, { registration_expiry_date: new Date(`${day(60)}T00:00:00Z`) }), null);
    assert.deepEqual(await docs.documentManagedExpiryFields(prisma, managed.id), { registration: true, insurance: false });
  });
});

describe("Asset expiry reminders (disposable DB)", () => {
  const subjectRows = (id: string) => prisma.asset_expiry_reminders.findMany({ where: { subject_id: id }, orderBy: { created_at: "asc" } });

  it("every threshold, once each, on Kuwait calendar days; a vehicle without an uploaded Daftar is included", async () => {
    const base = new Date("2027-03-01T05:00:00Z"); // 08:00 Kuwait
    const expiry = day(30, base);
    const a = await vehicle({ registration: expiry });
    const seen: string[] = [];
    for (const offset of [0, 10, 15, 20, 23, 29, 30, 31, 37, 38, 45]) {
      const now = new Date(base.getTime() + offset * 86_400_000);
      await runAssetExpiryReminders({ now });
      await runAssetExpiryReminders({ now }); // same day again: nothing new
      // Simulated days pass between runs: age the notifications so the
      // notification service's 30-second duplicate guard does not apply.
      await prisma.$executeRaw`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE entity_id = ${a.id}::uuid`;
      seen.push(...(await subjectRows(a.id)).map((r) => r.reminder_key).filter((k) => !seen.includes(k)));
    }
    assert.deepEqual(seen, ["before_30", "before_15", "before_7", "before_1", "expires_today", "expired_week_0", "expired_week_1", "expired_week_2"]);
    const rows = await subjectRows(a.id);
    assert.equal(rows.length, seen.length, "no duplicates");
    assert.ok(rows.every((r) => r.status === "sent" && r.recipients_count >= 1));
    const notes = await prisma.notifications.findMany({ where: { event_key: "asset.registration_expiry", entity_id: a.id }, select: { recipient_role: true, title: true } });
    assert.ok(notes.every((n) => n.recipient_role === "maintenance_manager" || n.recipient_role === null));
    assert.ok(notes.some((n) => /expires today/.test(n.title)));
  });

  it("Kuwait day boundary: 23:59 Kuwait is still 2 days before; 00:00 Kuwait is 1 day before", async () => {
    const expiry = "2027-05-10";
    const a = await vehicle({ registration: expiry });
    await runAssetExpiryReminders({ now: new Date("2027-05-08T20:59:00Z") });
    assert.deepEqual((await subjectRows(a.id)).map((r) => [r.reminder_key, r.days_remaining]), [["before_7", 2]]);
    await runAssetExpiryReminders({ now: new Date("2027-05-08T21:00:00Z") });
    assert.deepEqual((await subjectRows(a.id)).map((r) => [r.reminder_key, r.days_remaining]), [["before_7", 2], ["before_1", 1]]);
  });

  it("missed runs: no flood — only the current threshold is sent", async () => {
    const a = await vehicle({ insurance: "2027-08-20" });
    await runAssetExpiryReminders({ now: new Date("2027-08-17T05:00:00Z") }); // first run ever: 3 days left
    assert.deepEqual((await subjectRows(a.id)).map((r) => r.reminder_key), ["before_7"]);
    await runAssetExpiryReminders({ now: new Date("2027-10-01T05:00:00Z") }); // weeks later
    assert.deepEqual((await subjectRows(a.id)).map((r) => r.reminder_key), ["before_7", "expired_week_5"]);
  });

  it("restart recovery: a reminder saved but not sent is sent once by a later run; concurrent runners send once", async () => {
    const a = await vehicle({ registration: "2027-09-15" });
    const now = new Date("2027-09-14T05:00:00Z");
    await prisma.$executeRaw`INSERT INTO asset_expiry_reminders (subject_type, subject_id, asset_id, expiry_date, reminder_key, days_remaining, kuwait_date, updated_at)
      VALUES ('asset_registration', ${a.id}::uuid, ${a.id}::uuid, '2027-09-15', 'before_1', 1, '2027-09-14', now() - interval '1 hour')`;
    await Promise.all([runAssetExpiryReminders({ now }), runAssetExpiryReminders({ now }), runAssetExpiryReminders({ now })]);
    const rows = await subjectRows(a.id);
    assert.deepEqual(rows.map((r) => [r.reminder_key, r.status]), [["before_1", "sent"]]);
    const notes = await prisma.notifications.count({ where: { event_key: "asset.registration_expiry", entity_id: a.id } });
    assert.ok(rows[0].recipients_count >= 1);
    assert.equal(notes, rows[0].recipients_count, "one notification per recipient, not three");
  });

  it("delivery failure: detected (status failed), retried by a later check, delivered once; gives up after 5 attempts", async () => {
    const a = await vehicle({ registration: "2027-12-20" });
    const now = new Date("2027-12-19T05:00:00Z");
    // Make the in-app notification insert fail for this asset only (disposable DB).
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION adr_fail_notifications() RETURNS trigger AS $$ BEGIN IF NEW.entity_id = '${a.id}'::uuid THEN RAISE EXCEPTION 'simulated delivery failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER adr_fail_notifications BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION adr_fail_notifications()`);
    try {
      const s1 = await runAssetExpiryReminders({ now });
      assert.ok(s1.failed >= 1, "failure counted in the run summary");
      const r1 = (await subjectRows(a.id))[0];
      assert.equal(r1.status, "failed");
      assert.equal(r1.attempts, 1);
      // Too soon to retry (10 minutes): nothing happens.
      await runAssetExpiryReminders({ now });
      assert.equal((await subjectRows(a.id))[0].attempts, 1);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS adr_fail_notifications ON notifications`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS adr_fail_notifications()`);
    }
    // Later check (simulate 15 minutes passing): retried and delivered once.
    await prisma.$executeRaw`UPDATE asset_expiry_reminders SET updated_at = now() - interval '15 minutes' WHERE subject_id = ${a.id}::uuid`;
    await Promise.all([runAssetExpiryReminders({ now }), runAssetExpiryReminders({ now })]);
    const r2 = await subjectRows(a.id);
    assert.equal(r2.length, 1);
    assert.equal(r2[0].status, "sent");
    assert.equal(r2[0].attempts, 2);
    assert.equal(await prisma.notifications.count({ where: { event_key: "asset.registration_expiry", entity_id: a.id } }), r2[0].recipients_count);
    // A reminder that kept failing 5 times is left for review, not retried forever.
    const b = await vehicle({ registration: "2027-12-20" });
    await prisma.$executeRaw`INSERT INTO asset_expiry_reminders (subject_type, subject_id, asset_id, expiry_date, reminder_key, days_remaining, kuwait_date, status, attempts, updated_at)
      VALUES ('asset_registration', ${b.id}::uuid, ${b.id}::uuid, '2027-12-20', 'before_1', 1, '2027-12-19', 'failed', 5, now() - interval '1 hour')`;
    await runAssetExpiryReminders({ now });
    const rb = await subjectRows(b.id);
    assert.deepEqual(rb.map((r) => [r.status, r.attempts]), [["failed", 5]]);
    assert.equal(await prisma.notifications.count({ where: { entity_id: b.id } }), 0);
  });

  it("documents: superseded versions and reminders-off documents get nothing; photos never", async () => {
    const manager = (await contextFor("maintenance_manager"))!;
    const a = await vehicle();
    const now = new Date("2027-11-01T05:00:00Z");
    await upload(manager, a.id, { category: "inspection_certificate", name: "Annual inspection", expiryDate: "2027-11-05" });
    await upload(manager, a.id, { category: "operating_permit", expiryDate: "2027-11-05", remindersEnabled: false });
    const insp = (await current(a.id, "inspection_certificate"))!;
    await runAssetExpiryReminders({ now });
    assert.deepEqual((await subjectRows(insp.id)).map((r) => r.reminder_key), ["before_7"]);
    const permit = (await current(a.id, "operating_permit"))!;
    assert.equal((await subjectRows(permit.id)).length, 0, "reminders off");
    await upload(manager, a.id, { category: "inspection_certificate", name: "Annual inspection", expiryDate: "2028-11-05", renewsDocumentId: insp.id });
    await runAssetExpiryReminders({ now: new Date("2027-11-04T05:00:00Z") });
    assert.deepEqual((await subjectRows(insp.id)).map((r) => r.reminder_key), ["before_7"], "superseded version: no before_1");
    assert.ok((await subjectRows(insp.id))[0].resolved_at, "its open reminder was resolved by the renewal");
  });
});
