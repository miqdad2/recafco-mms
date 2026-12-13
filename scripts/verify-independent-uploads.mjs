// Local destructive fixtures ONLY. Run after npm run build. Requires a migrated
// disposable recafco_upload_test copy, with the standard asset and role fixtures.
// node --env-file=.env scripts/verify-independent-uploads.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { readFile, readdir, open, stat, truncate, utimes } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import ExcelJS from "exceljs";
import { chromium } from "playwright";

const u = new URL(process.env.DATABASE_URL);
assert(["127.0.0.1", "localhost"].includes(u.hostname));
u.pathname = "/recafco_upload_test";
const origin = "http://127.0.0.1:3217";
const dir = "unit4-" + randomUUID();
const env = { ...process.env, DATABASE_URL: u.href, MMS_UPLOAD_TEST_DIR: dir, E2E_BASE_URL: origin };
const db = new PrismaClient({ datasourceUrl: u.href });
const sessions = [];
const actors = new WeakMap();
const root = path.resolve("playwright", ".cache", dir);
const mb = 1024 * 1024;
const pdf = Buffer.from("%PDF-1.7 Unit 4");
let browser, server, previousLimit;

// Protocol fixture only. It validates framing and counts bytes, without
// claiming antivirus coverage. Never used by the application process itself.
let verdict = "OK";
const samples = [];
const scanner = createServer(socket => {
  let rest = Buffer.alloc(0), started = false, bytes = 0;
  socket.on("error", () => {});
  socket.on("data", chunk => {
    rest = Buffer.concat([rest, chunk]);
    if (!started) {
      if (rest.length < 10) return;
      assert.equal(rest.subarray(0, 10).toString(), "zINSTREAM\0");
      rest = rest.subarray(10);
      started = true;
    }
    while (rest.length >= 4) {
      const len = rest.readUInt32BE();
      if (rest.length < 4 + len) break;
      rest = rest.subarray(4 + len);
      bytes += len;
      if (len === 0) {
        assert(bytes > 0 && bytes <= 100 * mb);
        socket.end("stream: " + verdict + "\0");
        return;
      }
    }
  });
});

async function startServer() {
  server = spawn(process.execPath, ["--require", "./scripts/upload-memory.cjs", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3217"],
    { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  await new Promise((resolve, reject) => {
    server.once("exit", () => reject(new Error("Could not start isolated server")));
    server.stdout.on("data", chunk => {
      if (chunk.toString().includes("Ready")) resolve();
      for (const m of chunk.toString().matchAll(/UPLOAD_MEMORY (\d+) (\d+) (\d+)/g)) samples.push(m.slice(1).map(n => Math.round(Number(n) / mb)));
    });
  });
}

async function authHeaders(page, meta, size) {
  const cookie = (await page.context().cookies(origin)).map(c => c.name + "=" + c.value).join("; ");
  return { origin, cookie, "content-length": size, "content-type": "application/pdf", "x-attachment": encodeURIComponent(JSON.stringify(meta)) };
}

async function interrupt(page, meta, restart) {
  const headers = await authHeaders(page, meta, 100 * mb);
  const req = request(origin + "/api/attachments", { method: "POST", headers });
  req.on("error", () => {});
  req.write(Buffer.alloc(mb));
  const staging = path.join(root, ".staging");
  for (let i = 0; i < 100 && !(await readdir(staging)).length; i++) await new Promise(r => setTimeout(r, 50));
  const files = await readdir(staging);
  assert.equal(files.length, 1, "A staged file should exist before the client finishes sending");
  if (!restart) await upload(page, { ...meta, id: randomUUID() }, pdf, 429);
  if (restart) {
    const stopped = once(server, "exit");
    server.kill();
    await stopped;
    const stale = path.join(staging, files[0]);
    await utimes(stale, new Date(), new Date(Date.now() - 7200000));
    await startServer();
  }
  req.destroy();
  if (!restart) {
    for (let i = 0; i < 100 && (await readdir(staging)).length; i++) await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(await readdir(staging), []);
  }
  await upload(page, meta);
  assert.deepEqual(await readdir(staging), []);
}

async function asUser(slug) {
  const user = await db.auth_users.findFirstOrThrow({
    where: { profiles: { roles: { slug }, is_active: true }, is_active: true, deleted_at: null },
    select: { id: true, profile_id: true },
  });
  const token = randomUUID() + randomUUID();
  const session = await db.auth_sessions.create({ data: {
    user_id: user.id, profile_id: user.profile_id,
    session_token_hash: createHash("sha256").update(token).digest("hex"),
    expires_at: new Date(Date.now() + 600000), user_agent: "Unit4-local-test",
  } });
  sessions.push(session.id);
  const page = await browser.newPage({ baseURL: origin });
  actors.set(page, user.profile_id);
  page.setDefaultTimeout(20000);
  await page.context().addCookies([{ name: "recafco_session", url: origin, value: token, httpOnly: true }]);
  return page;
}

async function upload(page, meta, data = pdf, status = 200) {
  const res = await page.request.post("/api/attachments", {
    headers: { origin, "content-type": "application/pdf", "x-attachment": encodeURIComponent(JSON.stringify(meta)) },
    data, timeout: 90000,
  });
  const body = await res.json();
  assert.equal(res.status(), status, "Upload " + res.status() + " " + (body.error ?? "unexpected success"));
  if (status === 200) assert.equal(body.id, meta.id);
  return body;
}

async function create(page, asset) {
  const submission = randomUUID();
  const multipart = {
    submission_id: submission, intent: "submit_for_approval", asset_id: asset.id, asset_category: "Car",
    ordered_by: "Unit 4 fixture", date_of_order: new Date().toISOString().slice(0, 10),
    job_location: "Workshop", priority: "Normal", maintenance_type: "Break Down",
    operator_complaint: "Independent upload verification", worker_type: "Mechanical", req_parts_inventory_first: "1",
  };
  const send = async () => (await page.request.post("/api/job-cards", { headers: { origin }, multipart })).json();
  const result = await send();
  assert(result.ok, result.message);
  const again = await send();
  assert(again.replayed && result.jobCard.id === again.jobCard.id);
  return { parent: result.jobCard.id, batch: submission, kind: "new-job", name: "test.pdf", id: randomUUID(), category: "Report" };
}

async function checkControls(page, region) {
  if (!await page.evaluate(() => !!window.axe)) await page.addScriptTag({ path: path.resolve("node_modules/axe-core/axe.min.js") });
  const violations = await region.evaluate(async scope => {
    const result = await window.axe.run(scope, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return result.violations.map(v => [v.id, v.nodes.map(node => node.target)]);
  });
  assert.deepEqual(violations, []);
}

async function checkSelector(container) {
  const area = container.getByRole("region", { name: "File selection" });
  await area.getByRole("button", { name: "Choose Files", exact: true }).and(area.locator("button:enabled")).waitFor();
  await area.getByRole("heading", { name: "Attachments (Optional)" }).waitFor();
  await area.getByText("or drag files here", { exact: true }).waitFor();
  await area.getByText("PDF, JPG, PNG, WEBP, XLS, XLSX, DOC, or DOCX", { exact: true }).waitFor();
  await area.getByText("No files selected", { exact: true }).waitFor();
  assert.doesNotMatch(await area.innerText(), /MB per file|MB total|sent individually/);
}

async function throughPanel(page, url, label, parent, approval = false) {
  await page.goto(url);
  const purchase = label === "purchase";
  const submit = page.getByRole("button", { name: purchase ? "Upload document" : "Upload files", exact: true });
  const form = page.locator("form").filter({ has: submit });
  const picker = form.locator("[data-attachment-picker]");
  await checkSelector(form);
  if (purchase) await page.locator("select[name=file_type]").selectOption("invoice");
  const name = label + ".pdf";
  await picker.setInputFiles({ name, mimeType: "application/pdf", buffer: pdf });
  await form.getByText("1 file selected").waitFor();
  await checkControls(page, form.getByRole("region", { name: "File selection" }));
  const decision = page.getByRole("button", { name: "Approve", exact: true });
  if (approval) {
    await page.getByText(/Finish, remove or skip/).first().waitFor();
    assert(await decision.isDisabled());
  }
  const uploaded = page.waitForRequest("**/api/attachments");
  if (purchase) await page.route("**/api/attachments", route => route.abort(), { times: 1 });
  await submit.click();
  const meta = JSON.parse(decodeURIComponent((await uploaded).headers()["x-attachment"]));
  assert.equal(meta.parent, parent);
  if (purchase) {
    const retry = page.getByRole("button", { name: "Retry " + name });
    await retry.waitFor();
    assert(await decision.isDisabled());
    await retry.click();
  }
  await page.getByText(/1 of 1 attachments uploaded/).waitFor();
  if (approval) assert(await decision.isEnabled());
  await checkControls(page, page.getByRole("region", { name: "Attachment results" }));
  const receipt = await db.attachment_uploads.findUniqueOrThrow({ where: { id: meta.id } });
  const bucket = purchase ? "purchase-files" : label === "asset" ? "asset-files" : "work-order-files";
  const key = bucket + "/" + receipt.file_path;
  assert.deepEqual(await readFile(path.join(root, key)), pdf);
  await page.reload();
  assert.deepEqual(await (await page.request.get("/api/files/" + key)).body(), pdf);
  console.log("PASS panel, simple selector, scoped axe, disk, refresh and authorized download", label);
  return key;
}

async function panels(admin, technician, asset, purchase, a, actor) {
  const created = await create(admin, asset);
  const parent = created.parent;
  const original = await db.work_orders.findUniqueOrThrow({ where: { id: parent } });
  const technicianId = actors.get(technician);
  const snapshot = async () => JSON.stringify(await db.$queryRaw`
    SELECT (SELECT md5(string_agg(id::text || current_stock::text, ',' ORDER BY id)) FROM parts) stock,
           (SELECT md5(string_agg(md5(row_to_json(m)::text), ',' ORDER BY id)) FROM offline_inventory_movements m) movements,
           (SELECT count(*)::int FROM inventory_movements) inventory`);
  const before = await snapshot();
  const key = await throughPanel(admin, "/maintenance/work-orders/" + parent + "?tab=attachments", "job", parent);
  assert.equal((await technician.request.get("/api/files/" + key)).status(), 404);
  await db.work_orders.update({ where: { id: parent }, data: { status: "Assigned" } });
  await db.work_order_assignments.create({ data: { work_order_id: parent, technician_id: technicianId, assigned_by: actor } });
  await throughPanel(technician, "/technician/jobs/" + parent, "technician", parent);
  const mr = await db.parts_requests.create({ data: { work_order_id: parent, requested_by: actor, created_by: actor, status: "Requested" } });
  await throughPanel(admin, "/store/parts-requests/" + mr.id, "materials", mr.id, true);
  await throughPanel(admin, "/assets/" + asset.id + "?tab=documents", "asset", asset.id);
  await db.purchase_requests.update({ where: { id: purchase.id }, data: { status: "Pending Finance Approval" } });
  const previous = await db.purchase_requests.findUniqueOrThrow({ where: { id: purchase.id } });
  await throughPanel(admin, "/purchase/requests/" + purchase.id, "purchase", purchase.id, true);
  assert.equal((await admin.request.get("/api/files/purchase-files/" + previous.invoice_file_path)).status(), 404);
  assert.equal((await db.purchase_requests.findUniqueOrThrow({ where: { id: purchase.id } })).status, "Pending Finance Approval");
  assert.equal((await db.parts_requests.findUniqueOrThrow({ where: { id: mr.id } })).status, "Requested");
  assert.equal((await db.work_orders.findUniqueOrThrow({ where: { id: parent } })).work_order_number, original.work_order_number);
  assert.equal(await snapshot(), before);
  await db.work_orders.update({ where: { id: parent }, data: { created_at: new Date(Date.now() - 31 * 60000) } });
  await upload(admin, created, pdf, 403);
  await upload(technician, { ...a, kind: "job", batch: randomUUID(), id: randomUUID() }, pdf, 403);
  console.log("PASS stable numbering, stock and movements, approval guards, old slot denial and expired creation");
}

// Bypass the browser selector. The server should refuse an oversized
// Content-Length without waiting for the rest of the upload.
async function rejectOversize(page, meta, size, limit) {
  const headers = await authHeaders(page, meta, size);
  await new Promise((resolve, reject) => {
    const req = request(origin + "/api/attachments", { method: "POST", headers }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          assert.equal(res.statusCode, 413);
          assert.equal(JSON.parse(body).error, "File is too large. Maximum size is " + limit + " MB.");
          resolve();
        } catch (error) { reject(error); }
        finally { req.destroy(); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error("Server did not reject oversized request headers")));
    req.on("error", reject);
    req.flushHeaders();
  });
  assert.equal(await db.attachment_uploads.count({ where: { id: meta.id } }), 0);
  assert.equal(await db.work_order_attachments.count({ where: { client_upload_id: meta.id } }), 0);
  console.log("PASS backend 413 at", size, "bytes, limit", limit, "MB, no receipt or link");
}

async function integration() {
  const admin = await asUser("super_admin");
  const manager = await asUser("maintenance_manager");
  const asset = await db.assets.findFirstOrThrow({ where: { asset_code: "AST-BOBCAT-0001" }, select: { id: true } });
  const assetUrl = "/assets/" + asset.id + "?tab=documents";
  await db.app_settings.update({ where: { id: previousLimit.id }, data: { max_upload_size_mb: 10 } });
  await admin.goto(assetUrl);
  await checkSelector(admin);
  const a = await create(admin, asset);
  await rejectOversize(admin, { ...a, id: randomUUID() }, 11 * mb, 10);
  await db.app_settings.update({ where: { id: previousLimit.id }, data: { max_upload_size_mb: 100 } });
  const anonymous = await fetch(origin + "/api/attachments", { method: "POST", headers: { origin }, body: pdf });
  assert.equal(anonymous.status, 401);
  const b = await create(manager, asset);
  const result = await Promise.all([upload(admin, a), upload(admin, a), upload(manager, b)]);
  assert.equal(result.filter(r => r.replay).length, 1);
  const folder = path.join(root, "work-order-files", a.parent);
  const row = await db.work_order_attachments.findUniqueOrThrow({ where: { client_upload_id: a.id } });
  assert.equal(row.work_order_id, a.parent);
  assert.equal((await readdir(folder)).length, 1);
  assert.deepEqual(await readFile(path.join(root, "work-order-files", row.file_path)), pdf);
  console.log("PASS parent replay, two employees, concurrent retry, one physical file and link");
  await upload(admin, a, Buffer.from("%PDF-other contents"), 409);
  await upload(manager, a, pdf, 403);
  await upload(admin, { ...a, parent: b.parent }, pdf, 403);
  await upload(manager, { ...b, id: randomUUID(), batch: randomUUID(), kind: "job" }, pdf, 403);
  await upload(admin, { ...a, id: randomUUID() }, Buffer.from("not a pdf"), 400);
  console.log("PASS changed bytes, wrong owner/parent, creation-only manager, invalid signature");
  const disk = path.join(root, "work-order-files", row.file_path);
  const url = "/api/files/work-order-files/" + row.file_path;
  assert.deepEqual(await (await admin.request.get(url)).body(), pdf);
  // Simulate an existing ID from before receipt tracking: the unique index
  // must reject the insert and no extra physical file should remain.
  const old = await db.work_order_attachments.create({ data: {
    work_order_id: a.parent, attachment_type: "Other Document", file_path: row.file_path,
    file_name: "legacy.pdf", uploaded_by: row.uploaded_by,
  } });
  assert.equal(old.client_upload_id, null);
  assert.deepEqual(await (await admin.request.get(url)).body(), pdf);
  const collision = randomUUID();
  await db.work_order_attachments.update({ where: { id: old.id }, data: { client_upload_id: collision } });
  await upload(admin, { ...a, id: collision }, pdf, 503);
  assert.equal((await readdir(folder)).length, 1);
  await db.work_order_attachments.delete({ where: { id: old.id } });
  await admin.goto("/maintenance/work-orders/" + a.parent + "?tab=attachments");
  await admin.locator('form:has(input[value="' + row.id + '"]) button').click();
  await admin.locator('input[value="' + row.id + '"]').waitFor({ state: "detached" });
  await assert.rejects(readFile(disk), { code: "ENOENT" });
  assert.equal(await db.work_order_attachments.count({ where: { client_upload_id: a.id } }), 0);
  await upload(admin, a, pdf, 409);
  console.log("PASS historical NULL, download, rollback cleanup, deletion and late replay");

  const assetFile = { ...a, id: randomUUID(), parent: asset.id, kind: "asset", batch: randomUUID(), category: "Other" };
  await upload(admin, assetFile);
  assert((await upload(admin, assetFile)).replay);
  const document = await db.asset_documents.findUniqueOrThrow({ where: { client_upload_id: assetFile.id } });
  assert.deepEqual(await readFile(path.join(root, "asset-files", document.file_path)), pdf);
  const purchase = await db.purchase_requests.create({ data: { supplier: "Unit 4 fixture", created_by: row.uploaded_by } });
  const invoice = { ...assetFile, id: randomUUID(), parent: purchase.id, kind: "purchase", batch: randomUUID(), category: "invoice" };
  await upload(admin, invoice);
  assert((await upload(admin, invoice)).replay);
  const replacement = { ...invoice, batch: randomUUID(), id: randomUUID(), name: "replacement.pdf" };
  await upload(admin, replacement);
  await upload(admin, invoice, pdf, 409);
  const latest = await db.purchase_requests.findUniqueOrThrow({ where: { id: purchase.id } });
  assert.equal(latest.invoice_file_name, replacement.name);
  assert.deepEqual(await readFile(path.join(root, "purchase-files", latest.invoice_file_path)), pdf);
  const technician = await asUser("technician");
  await upload(technician, { ...a, kind: "job", batch: randomUUID(), id: randomUUID() }, pdf, 403);
  console.log("PASS asset persistence, purchase slot replacement, stale replay and unassigned technician denial");

  await panels(admin, technician, asset, purchase, a, row.uploaded_by);
  if (process.argv.includes('--panels')) return;
  const reference = randomUUID();
  await admin.goto("/store/offline-inventory/receive");
  await admin.locator("#r-manual-name").fill("Unit 4 receipt " + reference);
  await admin.locator("#r-category").selectOption({ index: 1 });
  await admin.locator("[name=quantity]").fill("1");
  await admin.locator("[name=reference_number]").fill(reference);
  await admin.locator("#r-wo").selectOption(a.parent);
  await checkSelector(admin);
  await admin.locator("[data-attachment-picker]").setInputFiles({ name: "receipt.pdf", mimeType: "application/pdf", buffer: pdf });
  await admin.getByText("1 file selected").waitFor();
  await admin.getByRole("button", { name: "Receive Material", exact: true }).click();
  await admin.getByText(/1 of 1 attachments uploaded/).waitFor();
  const movements = await db.offline_inventory_movements.findMany({ where: { reference_number: reference } });
  assert.equal(movements.length, 1);
  const proof = await db.attachment_uploads.findFirstOrThrow({ where: { batch_id: movements[0].id } });
  assert.equal(proof.parent_id, a.parent);
  assert.deepEqual(await readFile(path.join(root, "work-order-files", proof.file_path)), pdf);
  await upload(admin, { ...a, kind: "receipt", batch: movements[0].id, id: randomUUID() }, pdf, 409);
  assert.deepEqual(await db.offline_inventory_movements.findMany({ where: { reference_number: reference } }), movements);
  console.log("PASS linked receipt saved once and restricted to one proof");

  // Prepare only this newly created fixture for the normal closure UI.
  await db.jobCardRequirementConfirmation.createMany({ data: ["materials", "workers"].map(requirement => ({
    work_order_id: b.parent, requirement, confirmed_by: row.uploaded_by, reason: "Disposable closure fixture",
  })) });
  await admin.goto("/maintenance/daily-activity?status=ready-closure");
  await admin.getByRole("button", { name: "Request Closure", exact: true }).first().click();
  const modal = admin.getByRole("dialog").filter({ hasText: "Request Job Card Closure" });
  await checkSelector(modal);
  await modal.locator("[data-attachment-picker]").setInputFiles({ name: "closure.pdf", mimeType: "application/pdf", buffer: pdf });
  await modal.getByText("1 file selected").waitFor();
  await admin.route("**/api/attachments", route => route.abort("internetdisconnected"), { times: 1 });
  await modal.getByRole("button", { name: "Upload files before closure" }).click();
  const retry = modal.getByRole("button", { name: "Retry closure.pdf" });
  await retry.waitFor();
  const submitClosure = modal.getByRole("button", { name: "Request Closure", exact: true });
  assert(await submitClosure.isDisabled());
  const closureRequest = admin.waitForRequest("**/api/attachments");
  await retry.click();
  const closureId = JSON.parse(decodeURIComponent((await closureRequest).headers()["x-attachment"])).id;
  await modal.getByText(/1 of 1 attachments uploaded/).waitFor();
  await modal.locator("button:enabled").filter({ hasText: /^Request Closure$/ }).waitFor();
  await modal.getByRole("button", { name: "Cancel", exact: true }).last().click();
  const closureProof = await db.attachment_uploads.findUniqueOrThrow({ where: { id: closureId } });
  assert.deepEqual(await readFile(path.join(root, "work-order-files", closureProof.file_path)), pdf);
  console.log("PASS closure blocked while unresolved, retry then separate closure decision");

  // An Excel attachment is an Office document, not a generic ZIP or an import.
  const sheet = new ExcelJS.Workbook();
  sheet.addWorksheet("Sheet1").addRow(["Job Card"]);
  const xlsx = Buffer.from(await sheet.xlsx.writeBuffer());
  const wrong = Buffer.from(xlsx);
  for (let i = wrong.indexOf("xl/workbook.xml"); i >= 0; i = wrong.indexOf("xl/workbook.xml")) wrong[i] = 65;
  for (const data of [wrong, xlsx]) {
    const meta = { ...a, kind: "job", name: "report.xlsx", batch: randomUUID(), id: randomUUID() };
    const response = await admin.request.post("/api/attachments", {
      headers: { origin, "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "x-attachment": encodeURIComponent(JSON.stringify(meta)) }, data,
    });
    assert.equal(response.status(), data === wrong ? 400 : 200);
  }
  console.log("PASS genuine Excel document and invalid Office ZIP");
  const large = { ...a, kind: "job", batch: randomUUID() };
  const next = () => ({ ...large, id: randomUUID() });
  verdict = "Test FOUND";
  await upload(admin, next(), pdf, 422);
  verdict = "Limit ERROR";
  await upload(admin, next(), pdf, 503);
  verdict = "OK";
  await new Promise(resolve => scanner.close(resolve));
  const offline = next();
  await upload(admin, offline, pdf, 503);
  assert.equal(await db.attachment_uploads.count({ where: { id: offline.id } }), 0);
  assert.deepEqual(await readdir(path.join(root, ".staging")), []);
  scanner.listen(Number(env.MMS_CLAMD_PORT), "127.0.0.1");
  await once(scanner, "listening");
  console.log("PASS scanner offline, no link and no partial file");
  await interrupt(admin, next(), false);
  await interrupt(admin, next(), true);
  console.log("PASS scanner rejection and error, disconnect, interrupted server, stale cleanup and retry");

  const batch = randomUUID();
  const source = path.join(root, "source.pdf");
  const hash = async file => {
    const digest = createHash("sha256");
    for await (const part of createReadStream(file)) digest.update(part);
    return digest.digest("hex");
  };
  async function transfer(page, meta, size, expected = 200) {
    const headers = await authHeaders(page, meta, size);
    const res = await fetch(origin + "/api/attachments", {
      method: "POST", headers, body: createReadStream(source), duplex: "half",
    });
    const info = await res.json();
    assert.equal(res.status, expected, info.error);
    if (expected !== 200) return;
    const row = await db.work_order_attachments.findUniqueOrThrow({ where: { client_upload_id: meta.id } });
    const disk = path.join(root, "work-order-files", row.file_path);
    assert.equal((await stat(disk)).size, size);
    assert.equal(await hash(disk), await hash(source));
    if (size === 100 * mb) {
      const download = await fetch(origin + "/api/files/work-order-files/" + row.file_path, { headers: { cookie: headers.cookie } });
      assert.equal(download.status, 200);
      const digest = createHash("sha256");
      for await (const part of download.body) digest.update(part);
      assert.equal(digest.digest("hex"), await hash(source));
    }
  }
  const baseline = samples.at(-1);
  samples.length = 0;
  const start = Date.now();
  for (const n of [10, 25, 80, 85, 100, 100, 100]) {
    const size = n * mb;
    const handle = await open(source, "w");
    // One blank page with a whitespace content stream and a valid xref.
    const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << >> /Contents 4 0 R >>"];
    let prefix = "%PDF-1.7\n", table = "xref\n0 5\n0000000000 65535 f \n";
    for (let i = 0; i < 4; i++) {
      table += String(prefix.length).padStart(10, "0") + " 00000 n \n";
      if (i < 3) prefix += (i + 1) + " 0 obj\n" + objects[i] + "\nendobj\n";
    }
    const trailer = table + "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n";
    const tail = "\n%%EOF\n";
    const offset = size - trailer.length - String(size).length - tail.length;
    const end = "\nendstream\nendobj\n" + trailer + offset + tail;
    const header = "4 0 obj\n<< /Length LENGTH >>\nstream\n";
    const length = size - prefix.length - header.length + 6 - String(size).length - end.length;
    await handle.writeFile(prefix + header.replace("LENGTH", String(length)));
    const chunk = Buffer.alloc(65536, 32);
    for (let remaining = length; remaining > 0; remaining -= chunk.length) await handle.writeFile(chunk.subarray(0, remaining));
    await handle.writeFile(end);
    await handle.close();
    const meta = { ...next(), batch, name: n + ".pdf" };
    const t = Date.now();
    await Promise.all([transfer(admin, meta, size), ...(n === 80 ? [transfer(manager, { ...b, id: randomUUID() }, size)] : [])]);
    console.log("PASS", n, "MiB", Date.now() - t, "ms incl verification", n === 80 ? "two employees" : "");
  }
  await upload(admin, { ...next(), batch }, pdf, 413);
  await rejectOversize(admin, next(), 100 * mb + 1, 100);
  await truncate(source, 101 * mb);
  await rejectOversize(admin, next(), (await stat(source)).size, 100);
  assert.deepEqual(await readdir(path.join(root, ".staging")), []);
  console.log("PASS 500 MiB exact, both overflows rejected. Elapsed ms", Date.now() - start,
    "Next RSS, heap, external MiB baseline", baseline, "peaks", baseline.map((_, i) => Math.max(...samples.map(s => s[i]))));
}

try {
  assert.equal((await db.$queryRaw`SELECT current_database() AS db`)[0].db, "recafco_upload_test");
  const settings = await db.app_settings.findUniqueOrThrow({ where: { id: "00000000-0000-0000-0000-000000000001" }, select: { id: true, max_upload_size_mb: true } });
  previousLimit = settings;
  assert([10, 100].includes(settings.max_upload_size_mb));
  if (process.argv.includes("--browser-only")) await db.app_settings.update({ where: { id: settings.id }, data: { max_upload_size_mb: 100 } });
  scanner.listen(0, "127.0.0.1");
  await once(scanner, "listening");
  env.MMS_CLAMD_PORT = String(scanner.address().port);
  env.MMS_VERIFIED_SCAN_MB = "100";
  await startServer();
  console.log("Isolated storage", dir);
  if (!process.argv.includes("--browser-only")) {
    browser = await chromium.launch();
    await integration();
  }
  if (!process.argv.includes("--browser-only") && !process.argv.includes("--panels")) {
    const admin = await asUser("super_admin");
    const counts = [];
    for (let i = 0; i < 61; i++) {
      const res = await admin.request.post("/api/attachments", { headers: { origin }, data: pdf });
      counts.push(res.status());
    }
    assert.equal(counts[60], 429);
    assert(counts.includes(400));
    console.log("PASS per-user rate limit");
  }
  if (!process.argv.includes("--api-only")) {
    if (!process.argv.includes("--browser-only")) env.MMS_LARGE_FIXTURE = path.join(root, "source.pdf");
    const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "attachment-selection.spec.ts", "--reporter=list", "--trace=off"],
      { env, stdio: "inherit", windowsHide: true });
    assert.equal((await once(child, "exit"))[0], 0);
  }
} finally {
  server?.kill();
  scanner.close();
  await browser?.close();
  if (previousLimit) await db.app_settings.update({ where: { id: previousLimit.id }, data: { max_upload_size_mb: previousLimit.max_upload_size_mb } });
  await db.auth_sessions.deleteMany({ where: { id: { in: sessions } } });
  await db.$disconnect();
}
