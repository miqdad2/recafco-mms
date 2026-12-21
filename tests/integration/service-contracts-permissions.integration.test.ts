// Service Contracts & Warranty authorization against a REAL, DISPOSABLE
// PostgreSQL database. Every server entry point is called directly, as a
// crafted request would, for each role: create, edit, details, file upload
// authorization, file removal and download. Roles with no account in the
// test database get a throwaway account for the run (deleted afterwards).
// Refuses to run unless DATABASE_URL names a "*_test" database.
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
const permissions = await import("@/lib/security/permissions");
const fileRoute = await import("@/app/api/files/[bucket]/[...path]/route");

type Context = Awaited<ReturnType<typeof requireUser>>;

const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `SC-PERM-${Date.now()}`;
const sessionIds: string[] = [];
const contractIds: string[] = [];
const throwawayProfiles: string[] = [];
const emailFor = new Map<string, string>();

// The roles the business asked for (migration 20261221010000).
const MANAGE_ROLES = ["super_admin", "maintenance_manager", "maintenance_supervisor", "maintenance_data_entry", "purchase_manager"];
const READ_ONLY_ROLES = ["ceo_management", "viewer_auditor", "maintenance_engineer"];

async function accountFor(slug: string): Promise<string> {
  const known = emailFor.get(slug);
  if (known) return known;
  const existing = await prisma.auth_users.findFirst({
    where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
    select: { email: true },
  });
  if (existing) {
    emailFor.set(slug, existing.email);
    return existing.email;
  }
  const role = await prisma.roles.findFirst({ where: { slug }, select: { id: true } });
  assert.ok(role, `role ${slug} must exist in the test database`);
  const profileId = randomUUID();
  const email = `${RUN.toLowerCase()}-${slug.replace(/_/g, "-")}@test.invalid`;
  await prisma.profiles.create({ data: { id: profileId, full_name: `${RUN} ${slug}`, role_id: role.id } });
  // Never signs in with a password: the test creates its session row itself.
  await prisma.auth_users.create({ data: { profile_id: profileId, email, password_hash: "!test-account-no-password" } });
  throwawayProfiles.push(profileId);
  emailFor.set(slug, email);
  return email;
}

async function signInAsRole(slug: string): Promise<Context> {
  const email = await accountFor(slug);
  const user = await prisma.auth_users.findFirstOrThrow({ where: { email }, select: { id: true, profile_id: true } });
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
    select: { id: true },
  });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  const context = await requireUser();
  assert.equal(context.role?.slug, slug);
  return context;
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

const contractForm = (title: string, assetId: string, recordType = "service_contract") =>
  form({ record_type: recordType, asset_id: assetId, contract_title: title, service_company: "Gulf Services", start_date: "2026-01-01", end_date: "2026-12-31" });

async function deniedUpload(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => error instanceof UploadProblem && error.status === 403);
}

async function redirected(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => String((error as { digest?: string })?.digest ?? error).includes("NEXT_REDIRECT"));
}

async function download(path: string) {
  const parts = path.split("/");
  const response = await fileRoute.GET(new Request(`http://localhost/api/files/asset-files/${path}`), {
    params: Promise.resolve({ bucket: "asset-files", path: parts }),
  });
  return response.status;
}

async function accessDeniedAudits(actorId: string, assetId: string) {
  return prisma.audit_logs.count({ where: { actor_id: actorId, action: "file.access_denied", entity_id: assetId } });
}

describe("Service Contracts & Warranty authorization (disposable DB)", () => {
  let assetId: string;
  let ownerId: string;
  let seededContractId: string;
  let seededFileId: string;
  let seededFilePath: string;

  before(async () => {
    const asset = await prisma.assets.findFirst({ where: { deleted_at: null }, select: { id: true }, orderBy: { asset_code: "asc" } });
    assert.ok(asset, "the test database needs an asset");
    assetId = asset.id;
    // A record created before this change, as it sits in the database today.
    const owner = await signInAsRole("maintenance_data_entry");
    ownerId = owner.userId;
    const legacy = await prisma.service_contracts.create({
      data: { asset_id: assetId, contract_title: `${RUN} existing`, service_company: "Legacy Co", start_date: new Date("2026-01-01"), end_date: new Date("2026-12-31"), created_by: owner.userId },
      select: { id: true },
    });
    seededContractId = legacy.id;
    contractIds.push(legacy.id);
  });

  // Seeds one attachment row on the existing record (no bytes on disk needed).
  async function seedFile() {
    seededFilePath = `${assetId}/${Date.now()}-${randomBytes(3).toString("hex")}-certificate.pdf`;
    const file = await prisma.service_contract_attachments.create({
      data: { service_contract_id: seededContractId, asset_id: assetId, client_upload_id: randomUUID(), document_type: "Warranty Certificate", file_name: "certificate.pdf", file_path: seededFilePath, uploaded_by: ownerId, file_size: 1024 },
      select: { id: true },
    });
    seededFileId = file.id;
  }

  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    await prisma.service_contract_attachments.deleteMany({ where: { service_contract_id: { in: contractIds } } });
    await prisma.service_contracts.deleteMany({ where: { id: { in: contractIds } } });
    await prisma.audit_logs.deleteMany({ where: { entity_type: "service_contract", entity_id: { in: contractIds } } });
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    if (throwawayProfiles.length) {
      await prisma.audit_logs.deleteMany({ where: { actor_id: { in: throwawayProfiles } } });
      await prisma.auth_users.deleteMany({ where: { profile_id: { in: throwawayProfiles } } });
      await prisma.profiles.deleteMany({ where: { id: { in: throwawayProfiles } } });
    }
    await prisma.$disconnect();
  });

  it("the migration grants service_contracts.manage to exactly the five agreed roles", async () => {
    const rows = await prisma.role_permissions.findMany({
      where: { permissions: { key: "service_contracts.manage" } },
      select: { roles: { select: { slug: true } } },
    });
    assert.deepEqual(rows.map((r) => r.roles.slug).sort(), [...MANAGE_ROLES].sort());
  });

  it("Asset Register edit rights are unchanged: Data Entry stays view-only there", async () => {
    const holders = await prisma.role_permissions.findMany({
      where: { permissions: { key: "assets.manage" } },
      select: { roles: { select: { slug: true } } },
    });
    assert.deepEqual(holders.map((r) => r.roles.slug).sort(), ["maintenance_data_entry", "maintenance_manager", "maintenance_supervisor", "super_admin"]);
    const dataEntry = await signInAsRole("maintenance_data_entry");
    assert.equal(permissions.canManageAssets(dataEntry), false);
    assert.equal(permissions.canManageServiceContracts(dataEntry), true);
    const manager = await signInAsRole("maintenance_manager");
    assert.equal(permissions.canManageAssets(manager), true);
    const purchase = await signInAsRole("purchase_manager");
    assert.equal(permissions.canManageAssets(purchase), false, "Purchase Manager gets no asset-register edit rights");
  });

  it("files.upload or assets.view alone never grants management", async () => {
    // Store Keeper holds files.upload; Engineer holds assets.view only.
    for (const slug of ["store_keeper", "maintenance_engineer", "ceo_management", "viewer_auditor", "technician"]) {
      const context = await signInAsRole(slug);
      assert.equal(permissions.canManageServiceContracts(context), false, `${slug} must not manage records`);
    }
  });

  for (const slug of MANAGE_ROLES) {
    it(`${slug}: creates, edits, uploads and removes files`, async () => {
      const actor = await signInAsRole(slug);
      const saved = await actions.saveServiceContractAction(contractForm(`${RUN} ${slug}`, assetId, "warranty"), randomUUID());
      assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
      if (!saved.ok) return;
      contractIds.push(saved.id);

      const updated = await actions.updateServiceContractAction(saved.id, contractForm(`${RUN} ${slug} edited`, assetId, "warranty"));
      assert.equal(updated.ok, true);

      const detail = await actions.getServiceContractDetailAction(saved.id);
      assert.equal(detail?.canEdit, true);
      assert.equal(detail?.canManageFiles, true);

      const upload = { id: randomUUID(), batch: randomUUID(), parent: saved.id, kind: "contract" as const, name: "a.pdf", category: "Warranty Certificate", remarks: "" };
      assert.equal((await uploadDestination(prisma, actor, upload)).folder, assetId);

      const file = await prisma.service_contract_attachments.create({
        data: { service_contract_id: saved.id, asset_id: assetId, client_upload_id: randomUUID(), document_type: "Invoice", file_name: "i.pdf", file_path: `${assetId}/${Date.now()}-i.pdf`, uploaded_by: actor.userId, file_size: 10 },
        select: { id: true },
      });
      assert.deepEqual(await actions.deleteServiceContractAttachmentAction(file.id), { ok: true });
      assert.equal(await prisma.service_contract_attachments.count({ where: { id: file.id } }), 0);
    });
  }

  it("Data Entry creates a Service Contract and a Warranty; another manager may edit them", async () => {
    await signInAsRole("maintenance_data_entry");
    const contract = await actions.saveServiceContractAction(contractForm(`${RUN} DE contract`, assetId), randomUUID());
    const warranty = await actions.saveServiceContractAction(contractForm(`${RUN} DE warranty`, assetId, "warranty"), randomUUID());
    assert.ok(contract.ok && warranty.ok);
    contractIds.push(contract.id, warranty.id);
    const types = await prisma.service_contracts.findMany({ where: { id: { in: [contract.id, warranty.id] } }, select: { id: true, record_type: true } });
    assert.equal(types.find((t) => t.id === contract.id)?.record_type, "service_contract");
    assert.equal(types.find((t) => t.id === warranty.id)?.record_type, "warranty");

    await signInAsRole("maintenance_supervisor");
    assert.equal((await actions.updateServiceContractAction(contract.id, contractForm(`${RUN} DE contract (checked)`, assetId))).ok, true);
  });

  for (const slug of READ_ONLY_ROLES) {
    it(`${slug}: views records and files, but every write is refused on the server`, async () => {
      await seedFile();
      const actor = await signInAsRole(slug);

      // Read: details with protected links, no edit rights.
      const detail = await actions.getServiceContractDetailAction(seededContractId);
      assert.ok(detail, "an existing record stays visible");
      assert.equal(detail.canEdit, false);
      assert.equal(detail.canManageFiles, false);
      assert.ok(detail.attachments.some((a) => a.id === seededFileId && a.url?.startsWith(`/api/files/asset-files/${assetId}/`)));

      // Create: refused, nothing saved.
      const submission = randomUUID();
      const created = await actions.saveServiceContractAction(contractForm(`${RUN} ${slug} create`, assetId), submission);
      assert.equal(created.ok, false);
      assert.equal(await prisma.service_contracts.count({ where: { client_submission_id: submission } }), 0);

      // Edit: refused, unchanged.
      const before = await prisma.service_contracts.findUniqueOrThrow({ where: { id: seededContractId }, select: { contract_title: true, updated_at: true } });
      const edited = await actions.updateServiceContractAction(seededContractId, contractForm(`${RUN} hijacked`, assetId, "warranty"));
      assert.equal(edited.ok, false);
      const afterEdit = await prisma.service_contracts.findUniqueOrThrow({ where: { id: seededContractId }, select: { contract_title: true, updated_at: true, record_type: true } });
      assert.equal(afterEdit.contract_title, before.contract_title);
      assert.equal(afterEdit.record_type, "service_contract");

      // Upload: refused for a saved record and for a creation batch.
      const upload = { id: randomUUID(), batch: randomUUID(), parent: seededContractId, name: "a.pdf", category: "Invoice", remarks: "" };
      await deniedUpload(uploadDestination(prisma, actor, { ...upload, kind: "contract" }));
      await deniedUpload(uploadDestination(prisma, actor, { ...upload, kind: "new-contract" }));

      // Remove (crafted request): refused, file kept, attempt audited.
      const removed = await actions.deleteServiceContractAttachmentAction(seededFileId);
      assert.equal(removed.ok, false);
      assert.equal(await prisma.service_contract_attachments.count({ where: { id: seededFileId } }), 1);
      assert.equal(await prisma.audit_logs.count({ where: { actor_id: actor.userId, action: "file.delete_denied", entity_id: seededFileId } }), 1);

      // Download: passes the entity check (the file itself is not on disk here,
      // so 404 — but no access-denied audit, unlike a refused role).
      const deniedBefore = await accessDeniedAudits(actor.userId, assetId);
      assert.equal(await download(seededFilePath), 404);
      assert.equal(await accessDeniedAudits(actor.userId, assetId), deniedBefore, `${slug} may download asset files`);
    });
  }

  it("technician: no access through direct server calls or crafted requests", async () => {
    await seedFile();
    const technician = await signInAsRole("technician");
    const submission = randomUUID();
    await redirected(actions.saveServiceContractAction(contractForm(`${RUN} tech`, assetId), submission));
    await redirected(actions.updateServiceContractAction(seededContractId, contractForm(`${RUN} tech edit`, assetId)));
    await redirected(actions.getServiceContractDetailAction(seededContractId));
    await redirected(actions.deleteServiceContractAttachmentAction(seededFileId));
    assert.equal(await prisma.service_contracts.count({ where: { client_submission_id: submission } }), 0);
    assert.equal(await prisma.service_contract_attachments.count({ where: { id: seededFileId } }), 1);
    const upload = { id: randomUUID(), batch: randomUUID(), parent: seededContractId, name: "a.pdf", category: "Invoice", remarks: "" };
    await deniedUpload(uploadDestination(prisma, technician, { ...upload, kind: "contract" }));
    await deniedUpload(uploadDestination(prisma, technician, { ...upload, kind: "new-contract" }));
    const deniedBefore = await accessDeniedAudits(technician.userId, assetId);
    assert.equal(await download(seededFilePath), 404);
    assert.equal(await accessDeniedAudits(technician.userId, assetId), deniedBefore + 1, "the download is refused and audited");
  });

  it("signed-out requests are refused", async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    assert.equal(await download(seededFilePath), 401);
    await assert.rejects(actions.saveServiceContractAction(contractForm(`${RUN} anon`, assetId), randomUUID()));
    await assert.rejects(actions.deleteServiceContractAttachmentAction(seededFileId));
    assert.equal(await prisma.service_contract_attachments.count({ where: { id: seededFileId } }), 1);
  });

  it("a crafted removal cannot reach a file outside its asset folder", async () => {
    const owner = await signInAsRole("maintenance_data_entry");
    const odd = await prisma.service_contract_attachments.create({
      data: { service_contract_id: seededContractId, asset_id: assetId, client_upload_id: randomUUID(), document_type: "Other Document", file_name: "x.pdf", file_path: `${randomUUID()}/x.pdf`, uploaded_by: owner.userId, file_size: 1 },
      select: { id: true },
    });
    const result = await actions.deleteServiceContractAttachmentAction(odd.id);
    assert.equal(result.ok, false);
    assert.equal(await prisma.service_contract_attachments.count({ where: { id: odd.id } }), 1);
    await prisma.service_contract_attachments.delete({ where: { id: odd.id } });
  });
});
