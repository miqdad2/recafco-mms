import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BYTES_PER_MB as MB, checkAttachmentBatch, checkAttachmentFile, effectiveMaxFileBytes, IMPORT_FILE_POLICY } from "@/lib/files/upload-policy";
import { buildStoredFileName, checkFileContent } from "@/lib/files/validation";
import { resolveUploadPath, savePrivateFileThenRecord, writeNewFileExclusive } from "@/lib/files/local-storage";

test("attachment settings respect the ceiling and leave imports independent", () => {
  for (const setting of [null, undefined, 0, -1, "invalid", Infinity]) {
    assert.equal(effectiveMaxFileBytes(setting), 10 * MB);
  }
  assert.equal(effectiveMaxFileBytes(3), 3 * MB);
  assert.equal(effectiveMaxFileBytes(101), 100 * MB);
  assert.equal(IMPORT_FILE_POLICY.maxFileBytes, 10 * MB);
  const check = (size: number, type = "image/jpeg") => checkAttachmentFile({ size, type }, { maxFileBytes: 100 * MB });
  assert.equal(check(100 * MB), null);
  assert.ok(check(100 * MB + 1));
  assert.ok(check(0));
  assert.ok(check(1, "text/html"));
});

test("batch limits include exactly 20 files and 500 MB", () => {
  const files = Array.from({ length: 20 }, () => ({ size: 25 * MB }));
  assert.equal(checkAttachmentBatch(files), null);
  assert.ok(checkAttachmentBatch(Array(21).fill({ size: 1 })));
  files[0].size--;
  assert.equal(checkAttachmentBatch(files), null);
  files[0].size += 2;
  assert.ok(checkAttachmentBatch(files));
});

const pdf = new File(["%PDF-1.7"], "receipt.PDF", { type: "application/pdf" });
test("the signature and extension must both agree with the declared type", async () => {
  assert.equal(await checkFileContent(pdf), null);
  assert.ok(await checkFileContent(new File(["html"], pdf.name, { type: pdf.type })));
  assert.ok(await checkFileContent(new File([pdf], "receipt.exe", { type: pdf.type })));
});

const bucket = "work-order-files";
test("storage preserves extensions and rejects paths outside the bucket", () => {
  const name = buildStoredFileName("a".repeat(300) + ".pdf", "0123456789abcdef", 1);
  assert.match(name, /^1-0123456789abcdef-a{76}\.pdf$/);
  for (const key of ["../work-order-files-old/x", "x/../y", "x\\y", "C:/file", "x\0y"]) {
    assert.throws(() => resolveUploadPath(bucket, key));
  }
});

test("failed inserts clean up only the new file and collisions preserve the original", async () => {
  const cwd = process.cwd();
  const root = await mkdtemp(path.join(tmpdir(), "recafco-upload-"));
  try {
    process.chdir(root);
    const first = await savePrivateFileThenRecord(bucket, "job", pdf, async () => 1);
    const stored = resolveUploadPath(bucket, first.path);
    await assert.rejects(writeNewFileExclusive(stored, new Uint8Array([1])), { code: "EEXIST" });
    await assert.rejects(savePrivateFileThenRecord(bucket, "job", pdf, async () => {
      throw new Error("insert failed");
    }), /insert failed/);
    assert.deepEqual(await readdir(path.dirname(stored)), [path.basename(stored)]);
    assert.equal(await readFile(stored, "utf8"), await pdf.text());
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("large uploads fail closed without explicit scanner coverage", async () => {
  const { scanCeiling, scanUpload } = await import("@/lib/files/upload-scan");
  const original = process.env;
  try {
    process.env = { ...original };
    delete process.env.MMS_CLAMD_PORT;
    delete process.env.MMS_VERIFIED_SCAN_MB;
    assert.equal(scanCeiling(), 25 * MB);
    await assert.rejects(scanUpload("unused", 26 * MB), /not confirmed/);
    process.env.MMS_CLAMD_PORT = "3310";
    assert.equal(scanCeiling(), 0);
    process.env.MMS_VERIFIED_SCAN_MB = "80";
    assert.equal(scanCeiling(), 80 * MB);
    process.env.MMS_VERIFIED_SCAN_MB = "110";
    assert.equal(scanCeiling(), 100 * MB);
  } finally {
    process.env = original;
  }
});
