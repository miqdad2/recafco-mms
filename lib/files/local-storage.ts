import "server-only";

import { randomBytes } from "crypto";
import { mkdir, open, statfs, unlink } from "fs/promises";
import path from "path";
import { URL } from "node:url";

import { ATTACHMENT_POLICY } from "./upload-policy";
import { scanUpload } from "./upload-scan";
import { buildStoredFileName, checkFileContent, safeStorageName, type PrivateFileBucket } from "@/lib/files/validation";

export function getUploadRoot() {
  // Disposable browser/integration tests must never share the real upload root.
  const testRoot = process.env.MMS_UPLOAD_TEST_DIR;
  if (testRoot) {
    const db = new URL(process.env.DATABASE_URL ?? "");
    // recafco_assetdocs_test: the disposable Asset Document Renewal test DB.
    if (!["127.0.0.1", "localhost"].includes(db.hostname) || !["/recafco_upload_test", "/recafco_assetdocs_test"].includes(db.pathname) ||
        !/^unit4-[a-f0-9-]+$/.test(testRoot)) throw new Error("Invalid test storage configuration.");
    return path.join(/*turbopackIgnore: true*/ process.cwd(), "playwright", ".cache", testRoot);
  }
  return path.join(process.cwd(), "uploads");
}

export function resolveUploadPath(bucket: PrivateFileBucket, storagePath: string) {
  // Private files live outside the build and are resolved only at runtime.
  const bucketRoot = path.resolve(/* turbopackIgnore: true */ getUploadRoot(), bucket);
  const pathParts = storagePath.split("/").filter(Boolean);
  // Every segment is a plain name: no "." / "..", no Windows separators or
  // drive letters, no NUL — and the result must sit INSIDE the bucket folder
  // (a bare prefix test would also accept a sibling such as
  // "work-order-files-old").
  if (!pathParts.length || pathParts.some((part) => part === "." || part === ".." || /[\\:\u0000]/.test(part))) {
    throw new Error("Invalid upload path.");
  }
  const fullPath = path.resolve(bucketRoot, ...pathParts);
  if (!fullPath.startsWith(bucketRoot + path.sep)) {
    throw new Error("Invalid upload path.");
  }

  return fullPath;
}

/**
 * Creates `fullPath` and writes `data` to it — only if no file exists there
 * yet (exclusive create, "wx"). An existing file is never opened, truncated
 * or removed: that case throws an error with code "EEXIST". If writing fails
 * after the file was created, the partly written file (which this call
 * created) is removed before the error is re-thrown.
 */
export async function writeNewFileExclusive(fullPath: string, data: Uint8Array | AsyncIterable<Uint8Array>) {
  const handle = await open(fullPath, "wx");
  try {
    if (data instanceof Uint8Array) await handle.writeFile(data);
    else for await (const chunk of data) await handle.writeFile(chunk);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(fullPath).catch(() => {});
    throw error;
  }
}

const MAX_NAME_ATTEMPTS = 3;

export async function savePrivateFile(bucket: PrivateFileBucket, folder: string, file: File) {
  if (file.size > ATTACHMENT_POLICY.largeFileThreshold) throw new Error("Use the independent upload screen for large files.");
  // Last line of defence for every upload path: never store a file whose
  // name / contents do not match its declared type.
  const contentProblem = await checkFileContent(file);
  if (contentProblem) throw new Error(contentProblem);
  const scopedFolder = safeStorageName(folder);

  // Each name carries 64 random bits, and exclusive creation guards
  // against overwrites even on a collision.
  for (let attempt = 1; ; attempt++) {
    const storagePath = `${scopedFolder}/${buildStoredFileName(file.name, randomBytes(8).toString("hex"))}`;
    const fullPath = resolveUploadPath(bucket, storagePath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    try {
      const disk = await statfs(path.dirname(fullPath));
      if (disk.bavail * disk.bsize < file.size + 64 * 1024 * 1024) {
        throw Object.assign(new Error("Storage is full."), { code: "ENOSPC" });
      }
      await writeNewFileExclusive(fullPath, file.stream());
      try { await scanUpload(fullPath, file.size); } catch (error) {
        await unlink(fullPath).catch(() => {});
        throw error;
      }
      return storagePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < MAX_NAME_ATTEMPTS) continue;
      throw error;
    }
  }
}

/**
 * Stores a file, then runs `record` (the database insert/update that links
 * it). If `record` fails, the file stored by THIS call is removed and the
 * error is re-thrown, so a failed save never leaves an unlinked file behind.
 * Only the newly generated path is ever deleted.
 */
export async function savePrivateFileThenRecord<T>(
  bucket: PrivateFileBucket,
  folder: string,
  file: File,
  record: (storagePath: string) => Promise<T>
): Promise<{ path: string; result: T }> {
  const storagePath = await savePrivateFile(bucket, folder, file);
  try {
    return { path: storagePath, result: await record(storagePath) };
  } catch (error) {
    await deletePrivateFileIfExists(bucket, storagePath);
    throw error;
  }
}

export async function openPrivateFile(bucket: PrivateFileBucket, storagePath: string) {
  return open(/* turbopackIgnore: true */ resolveUploadPath(bucket, storagePath), "r");
}

export async function deletePrivateFileIfExists(bucket: PrivateFileBucket, storagePath: string) {
  try {
    await unlink(/* turbopackIgnore: true */ resolveUploadPath(bucket, storagePath));
  } catch {
    // file may already be deleted or never written — safe to ignore
  }
}
