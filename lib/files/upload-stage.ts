import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, opendir, stat, statfs, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { getUploadRoot, resolveUploadPath } from "./local-storage";
import { getFileSecuritySettings } from "./settings";
import { UploadProblem, type AttachmentRequest } from "./upload-contract";
import { BYTES_PER_MB, checkAttachmentFile } from "./upload-policy";
import { scanUpload } from "./upload-scan";
import { buildStoredFileName, checkFileContent, type PrivateFileBucket } from "./validation";

let nextSweep = 0;
async function sweep(directory: string) {
  if (nextSweep > Date.now()) return;
  nextSweep = Date.now() + 3600000;
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile() || !/^[a-f0-9-]{36}\.part$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const info = await stat(file).catch(() => null);
    if (info && info.mtimeMs < Date.now() - 3600000) await discard(file);
  }
}

async function discard(file: string) {
  await unlink(file).catch(() => console.error("Could not remove staged upload", path.basename(file)));
}

async function readAt(handle: FileHandle, offset: number, length: number) {
  const data = Buffer.alloc(length);
  if ((await handle.read(data, 0, length, offset)).bytesRead !== length) throw new UploadProblem("Incomplete file.");
  return data;
}

// A PK signature alone also accepts ordinary ZIPs. Inspect only a bounded
// Office directory, never inflate the document on the application server.
async function checkOffice(handle: FileHandle, size: number, name: string) {
  const bad = new UploadProblem("Choose an original Word or Excel document.");
  const tail = await readAt(handle, Math.max(0, size - 65557), Math.min(size, 65557));
  const end = tail.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) throw bad;
  const length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
  if (length > 2 * BYTES_PER_MB || offset + length !== size - tail.length + end) throw bad;
  const directory = await readAt(handle, offset, length);
  const required = new Set(["[Content_Types].xml", /\.xlsx?$/i.test(name) ? "xl/workbook.xml" : "word/document.xml"]);
  let pos = 0;
  while (pos < length) {
    if (pos + 46 > length || directory.readUInt32LE(pos) !== 0x02014b50 || directory.readUInt16LE(pos + 8) & 1) throw bad;
    const next = pos + 46 + directory.readUInt16LE(pos + 28);
    const entry = directory.toString("utf8", pos + 46, next);
    if (/\.(exe|cmd|bat|ps1|vbs|js|scr)$|vbaProject\.bin$/i.test(entry)) throw bad;
    required.delete(entry);
    pos = next + directory.readUInt16LE(pos + 30) + directory.readUInt16LE(pos + 32);
  }
  if (pos !== length || required.size) throw bad;
}

export async function stageUpload(request: Request, input: AttachmentRequest) {
  const type = request.headers.get("content-type") ?? "";
  const size = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(size) || size <= 0 || request.headers.has("content-encoding")) {
    throw new UploadProblem("Choose a non-empty file with a known size.");
  }
  const { maxUploadSizeBytes } = await getFileSecuritySettings();
  const problem = checkAttachmentFile({ type, size }, { maxFileBytes: maxUploadSizeBytes });
  if (problem) throw new UploadProblem(problem, size > maxUploadSizeBytes ? 413 : 400);
  const directory = path.join(/* turbopackIgnore: true */ getUploadRoot(), ".staging");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  void sweep(directory).catch(() => console.error("Staging cleanup failed"));
  const disk = await statfs(directory);
  // Reserve 5 GiB plus four full transfers, including simultaneous admissions.
  if (disk.bavail * disk.bsize < (5120 + 400) * BYTES_PER_MB) {
    throw new UploadProblem("Low server storage. Contact IT before retrying.", 507);
  }
  // Asset document details are part of the fingerprint: a retry of the same
  // upload id with different dates is a conflict, not a replay.
  const hash = createHash("sha256").update(JSON.stringify(input.assetDocument
    ? [input.name, type, input.category, input.remarks, input.assetDocument]
    : [input.name, type, input.category, input.remarks]));
  const temp = path.join(directory, randomUUID() + ".part");
  const handle = await open(temp, "wx+", 0o600);
  try {
    const reader = request.body.getReader();
    let offset = 0, expired = false;
    const timer = setTimeout(() => {
      expired = true;
      void reader.cancel().catch(() => {});
    }, 270000);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > size) throw new UploadProblem("Unexpected file size.", 413);
        await handle.writeFile(value);
        offset += value.length;
        hash.update(value);
      }
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
    }
    if (expired || offset !== size || request.signal.aborted) throw new UploadProblem("Transfer interrupted. Retry this file.", 408);
    const head = await readAt(handle, 0, Math.min(size, 2048));
    const error = await checkFileContent(new File([head], input.name, { type }));
    if (error) throw new UploadProblem(error);
    if (head[0] === 80 && head[1] === 75) await checkOffice(handle, size, input.name);
    await handle.sync();
    await handle.close();
    await scanUpload(temp, size);
    return {
      file: { size, type, name: input.name }, fingerprint: hash.digest("hex"),
      discard: () => discard(temp),
      async publish(bucket: PrivateFileBucket, folder: string) {
        const relative = folder + "/" + buildStoredFileName(input.name, randomUUID().replaceAll("-", ""));
        const full = resolveUploadPath(bucket, relative);
        await mkdir(path.dirname(full), { recursive: true });
        // Same-volume hard link is atomic and refuses to overwrite any file.
        await link(temp, full);
        return relative;
      },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    await discard(temp);
    throw error;
  }
}
