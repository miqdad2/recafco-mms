import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { detachFiles, scheduleTransfer, uploadId } from "@/lib/files/upload-client";
import { attachmentRequest, CREATION_WINDOW_MS, isRecentCreation } from "@/lib/files/upload-contract";
import { writeNewFileExclusive } from "@/lib/files/local-storage";

test("only parent values enter the create request, retaining 20 separate file IDs", () => {
  const body = new FormData();
  body.set("ordered_by", "User");
  for (let i = 0; i < 20; i++) {
    body.set("doc_file_" + i, new File(["a"], i + ".pdf"));
    body.set("doc_remarks_" + i, String(i));
    body.set("doc_category_" + i, "Photo");
  }
  const files = detachFiles(body, "doc");
  assert.deepEqual([...body.keys()], ["ordered_by"]);
  assert.equal(new Set(files.map(f => f.id)).size, 20);
  assert.equal(files[19].remarks, "19");
});

test("creation access expires, with no future timestamp acceptance", () => {
  assert.ok(isRecentCreation(new Date(0), CREATION_WINDOW_MS));
  assert.ok(!isRecentCreation(new Date(0), CREATION_WINDOW_MS + 1));
  assert.ok(!isRecentCreation(new Date(1), 0));
});

test("attachment metadata rejects arbitrary paths and malformed IDs", () => {
  const input = { kind: "job", id: uploadId(), batch: uploadId(), parent: uploadId(), name: "a.pdf", category: "Report" };
  assert.ok(attachmentRequest.safeParse(input).success);
  for (const bad of [{ name: "../other.pdf" }, { parent: "bad" }, { path: "existing" }, { id: "" }]) {
    assert.ok(!attachmentRequest.safeParse({ ...input, ...bad }).success);
  }
});

test("two slots across queues, a cancelled waiting file never starts", async () => {
  let active = 0, maximum = 0, count = 0;
  const done = Promise.withResolvers<void>();
  for (let i = 0; i < 20; i++) {
    const controller = new AbortController();
    scheduleTransfer(controller.signal, async () => {
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active--;
      if (++count === 19) done.resolve();
    });
    if (i === 5) controller.abort();
  }
  await done.promise;
  assert.equal(maximum, 2);
  assert.equal(active, 0);
});

test("a partial disk write followed by ENOSPC leaves no file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mms-full-"));
  try {
    async function* partial() {
      yield new Uint8Array([1, 2]);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    await assert.rejects(writeNewFileExclusive(path.join(root, "test"), partial()), { code: "ENOSPC" });
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("large files wait for both slots, then small transfers can overlap again", async () => {
  const signal = new AbortController().signal;
  const events: string[] = [];
  const complete = Promise.withResolvers<void>();
  for (const [i, size] of [1, 26, 2, 3].entries()) {
    scheduleTransfer(signal, async () => {
      events.push("start" + i);
      await new Promise(resolve => setTimeout(resolve, 5));
      events.push("end" + i);
      if (events.length === 8) complete.resolve();
    }, size * 1024 * 1024);
  }
  await complete.promise;
  assert.deepEqual(events.slice(0, 6), ["start0", "end0", "start1", "end1", "start2", "start3"]);
});
