// Service Contracts & Warranty against a REAL, DISPOSABLE PostgreSQL
// database: record types, repeated saves, edit, attachment upload rules and
// removal. Refuses to run unless DATABASE_URL names a "*_test" database.
// No file bytes are written here (the browser check covers real uploads in
// an isolated upload folder).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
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

register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const actions = await import("@/app/actions/service-contracts");
const { uploadDestination } = await import("@/lib/files/upload-access");
const { UploadProblem } = await import("@/lib/files/upload-contract");

const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `SC-IT-${Date.now()}`;
const sessionIds: string[] = [];
const contractIds: string[] = [];

async function signInAs(email: string) {
  const user = await prisma.auth_users.findFirst({
    where: { email, is_active: true, deleted_at: null, profiles: { is_active: true } },
    select: { id: true, profile_id: true },
  });
  assert.ok(user, `${email} must exist and be active in the test database`);
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
    select: { id: true },
  });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  return requireUser();
}

async function signInAsRole(slug: string) {
  const user = await prisma.auth_users.findFirst({
    where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
    select: { email: true },
  });
  assert.ok(user, `an active ${slug} account is required`);
  return signInAs(user.email);
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function denied(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => error instanceof UploadProblem && error.status === 403);
}

describe("Service Contracts & Warranty (disposable DB)", () => {
  let assetId: string;
  let otherAssetId: string;

  before(async () => {
    const assets = await prisma.assets.findMany({ where: { deleted_at: null }, select: { id: true }, take: 2, orderBy: { asset_code: "asc" } });
    assert.equal(assets.length, 2, "the test database needs two assets");
    [assetId, otherAssetId] = assets.map((a) => a.id);
  });

  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    await prisma.service_contract_attachments.deleteMany({ where: { service_contract_id: { in: contractIds } } });
    await prisma.service_contracts.deleteMany({ where: { id: { in: contractIds } } });
    await prisma.audit_logs.deleteMany({ where: { entity_type: "service_contract", entity_id: { in: contractIds } } });
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("existing rows read as service contracts through the column default", async () => {
    const actor = await signInAsRole("maintenance_data_entry");
    const legacy = await prisma.service_contracts.create({
      data: { asset_id: assetId, contract_title: `${RUN} legacy`, service_company: "Legacy Co", start_date: new Date("2026-01-01"), end_date: new Date("2026-12-31"), created_by: actor.userId },
      select: { id: true, record_type: true, client_submission_id: true },
    });
    contractIds.push(legacy.id);
    assert.equal(legacy.record_type, "service_contract");
    assert.equal(legacy.client_submission_id, null);
    const detail = await actions.getServiceContractDetailAction(legacy.id);
    assert.equal(detail?.recordType, "service_contract");
    assert.equal(detail?.attachments.length, 0);
  });

  it("the database refuses an unknown record type", async () => {
    const actor = await signInAsRole("maintenance_data_entry");
    await assert.rejects(
      prisma.service_contracts.create({
        data: { asset_id: assetId, contract_title: `${RUN} bad`, service_company: "X", start_date: new Date("2026-01-01"), end_date: new Date("2026-01-02"), created_by: actor.userId, record_type: "lease" },
      })
    );
  });

  it("creates a warranty without attachments, and a repeated save returns the same record", async () => {
    await signInAsRole("maintenance_data_entry");
    const submission = randomUUID();
    const values = { record_type: "warranty", asset_id: assetId, contract_title: `${RUN} warranty`, service_company: "Maker Ltd", start_date: "2026-03-01", end_date: "2028-02-29" };
    const first = await actions.saveServiceContractAction(form(values), submission);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    contractIds.push(first.id);
    assert.equal(first.replay, false);
    const again = await actions.saveServiceContractAction(form(values), submission);
    assert.deepEqual(again, { ok: true, id: first.id, title: first.title, replay: true });
    assert.equal(await prisma.service_contracts.count({ where: { client_submission_id: submission } }), 1);
    const row = await prisma.service_contracts.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(row.record_type, "warranty");
    assert.equal(row.contract_status, "Active");
  });

  it("a refused form saves nothing and names the field", async () => {
    await signInAsRole("maintenance_data_entry");
    const submission = randomUUID();
    const result = await actions.saveServiceContractAction(form({ record_type: "service_contract", asset_id: assetId, contract_title: `${RUN} x`, service_company: "Y", start_date: "2026-05-01", end_date: "2026-04-01" }), submission);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.field, "end_date");
    assert.equal(await prisma.service_contracts.count({ where: { client_submission_id: submission } }), 0);
  });

  it("upload rules: creator within the creation batch, file managers later, never view-only roles", async () => {
    const dataEntry = await signInAsRole("maintenance_data_entry");
    const submission = randomUUID();
    const saved = await actions.saveServiceContractAction(
      form({ record_type: "service_contract", asset_id: assetId, contract_title: `${RUN} contract`, service_company: "Gulf Services", start_date: "2026-01-01", end_date: "2026-12-31" }),
      submission
    );
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    contractIds.push(saved.id);
    const request = (kind: "contract" | "new-contract", batch: string) => ({ id: randomUUID(), batch, parent: saved.id, kind, name: "a.pdf", category: "Contract Document", remarks: "" });

    const dest = await uploadDestination(prisma, dataEntry, request("new-contract", submission));
    assert.deepEqual(dest, { bucket: "asset-files", folder: assetId, entity: "service_contract", url: `/assets/service-contracts?view=${saved.id}` });
    await denied(uploadDestination(prisma, dataEntry, request("new-contract", randomUUID())));
    assert.equal((await uploadDestination(prisma, dataEntry, request("contract", randomUUID()))).folder, assetId);

    // Manager: holds service_contracts.manage, so may add files later, but
    // never inside someone else's creation batch.
    const manager = await signInAsRole("maintenance_manager");
    assert.equal((await uploadDestination(prisma, manager, request("contract", randomUUID()))).folder, assetId);
    await denied(uploadDestination(prisma, manager, request("new-contract", submission)));
    // Engineer: assets.view only. Technician: files.upload without assets.view.
    const engineer = await signInAsRole("maintenance_engineer");
    await denied(uploadDestination(prisma, engineer, request("contract", randomUUID())));
    const technician = await signInAsRole("technician");
    await denied(uploadDestination(prisma, technician, request("contract", randomUUID())));
    // Unknown record.
    await denied(uploadDestination(prisma, dataEntry, { ...request("contract", randomUUID()), parent: randomUUID() }));
  });

  it("edit changes the type and details but never the asset (its files live in that asset folder)", async () => {
    await signInAsRole("maintenance_data_entry");
    const saved = await actions.saveServiceContractAction(
      form({ record_type: "service_contract", asset_id: assetId, contract_title: `${RUN} edit`, service_company: "Before", start_date: "2026-01-01", end_date: "2026-12-31" }),
      randomUUID()
    );
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    contractIds.push(saved.id);
    const updated = await actions.updateServiceContractAction(
      saved.id,
      form({ record_type: "warranty", asset_id: otherAssetId, contract_title: `${RUN} edited`, service_company: "After", start_date: "2026-01-01", end_date: "2027-12-31", renewal_date: "2027-11-30" })
    );
    assert.equal(updated.ok, true);
    const row = await prisma.service_contracts.findUniqueOrThrow({ where: { id: saved.id } });
    assert.equal(row.asset_id, assetId);
    assert.equal(row.record_type, "warranty");
    assert.equal(row.service_company, "After");
    assert.equal(row.renewal_date?.toISOString().slice(0, 10), "2027-11-30");

    await signInAsRole("maintenance_engineer");
    const refused = await actions.updateServiceContractAction(saved.id, form({ record_type: "service_contract", contract_title: "x", service_company: "y", start_date: "2026-01-01", end_date: "2026-12-31" }));
    assert.equal(refused.ok, false);
  });

  it("details list files with protected asset-file links; removal needs file rights", async () => {
    const dataEntry = await signInAsRole("maintenance_data_entry");
    const saved = await actions.saveServiceContractAction(
      form({ record_type: "warranty", asset_id: assetId, contract_title: `${RUN} files`, service_company: "Maker", start_date: "2026-01-01", end_date: "2027-01-01" }),
      randomUUID()
    );
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    contractIds.push(saved.id);
    // A link row as the upload route creates it (no bytes on disk needed).
    const file = await prisma.service_contract_attachments.create({
      data: { service_contract_id: saved.id, asset_id: assetId, client_upload_id: randomUUID(), document_type: "Warranty Certificate", file_name: "certificate.pdf", file_path: `${assetId}/${Date.now()}-certificate.pdf`, uploaded_by: dataEntry.userId, file_size: 2048 },
    });
    const detail = await actions.getServiceContractDetailAction(saved.id);
    assert.equal(detail?.attachments.length, 1);
    assert.equal(detail?.attachments[0].url, `/api/files/asset-files/${assetId}/${file.file_path.split("/")[1]}`);
    assert.equal(detail?.canManageFiles, true);

    await signInAsRole("maintenance_engineer");
    const viewer = await actions.getServiceContractDetailAction(saved.id);
    assert.equal(viewer?.canManageFiles, false, "view-only roles see the files but cannot change them");
    assert.equal(viewer?.attachments.length, 1);
    const refused = await actions.deleteServiceContractAttachmentAction(file.id);
    assert.equal(refused.ok, false);
    assert.equal(await prisma.service_contract_attachments.count({ where: { id: file.id } }), 1);

    await signInAsRole("maintenance_data_entry");
    assert.deepEqual(await actions.deleteServiceContractAttachmentAction(file.id), { ok: true });
    assert.equal(await prisma.service_contract_attachments.count({ where: { id: file.id } }), 0);
    const again = await actions.deleteServiceContractAttachmentAction(file.id);
    assert.equal(again.ok, false);
  });
});
