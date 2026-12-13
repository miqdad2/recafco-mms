import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAttachments, WIZARD_FILE_BUDGET } from "@/lib/files/attachment-selection";
import { ATTACHMENT_POLICY, BYTES_PER_MB } from "@/lib/files/upload-policy";

function pdf(name: string, body = "example") {
  return new File(["%PDF-", body], name, { type: "application/pdf", lastModified: 1 });
}
const limits = {
  count: ATTACHMENT_POLICY.maxFilesPerBatch,
  total: WIZARD_FILE_BUDGET,
  perFile: ATTACHMENT_POLICY.defaultMaxFileBytes,
};

test("incremental picks compare bytes when all metadata matches", async () => {
  const a = pdf("photo.pdf", "A");
  const b = pdf("photo.pdf", "B");
  const result = await selectAttachments([a], [pdf(a.name, "A"), b, b], limits);
  assert.deepEqual(result.accepted, [b]);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /already selected/);
});

test("single slots and batches stop at their exact count", async () => {
  const files = Array.from({ length: 21 }, (_, i) => pdf(i + ".pdf"));
  for (const count of [1, 20]) {
    const selection = await selectAttachments([], files, { ...limits, count });
    assert.equal(selection.accepted.length, count);
    assert.equal(selection.errors.length, 1);
  }
});

test("file and aggregate boundaries are inclusive and report the active limits", async () => {
  const file = pdf("a.pdf");
  const second = pdf("b.pdf");
  assert.equal(WIZARD_FILE_BUDGET, 500 * BYTES_PER_MB);
  const exact = { ...limits, perFile: file.size, total: 2 * file.size };
  assert.equal((await selectAttachments([file], [second], exact)).accepted.length, 1);
  const big = await selectAttachments([], [pdf("big.pdf", "example!")], exact);
  assert.equal(big.errors[0], "This file is too large. Please choose a smaller file.");
  for (const total of [WIZARD_FILE_BUDGET]) {
    const previous = { name: "prior.pdf", size: total - second.size } as File;
    const result = await selectAttachments([previous], [second, file], { ...limits, total });
    assert.deepEqual(result.accepted, [second]);
    assert.match(result.errors[0], /remove a file or choose a smaller one/);
  }
});

test("empty, unsupported and mislabeled selections never enter a form", async () => {
  const result = await selectAttachments([], [
    new File([], "empty.pdf"), new File(["text"], "text.txt", { type: "text/plain" }),
    new File(["text"], "false.pdf", { type: "application/pdf" }), pdf("ok.pdf")
  ], limits);
  assert.deepEqual(result.accepted.map(f => f.name), ["ok.pdf"]);
  assert.equal(result.errors.length, 3);
});
