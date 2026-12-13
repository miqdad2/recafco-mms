import "server-only";

import { randomBytes } from "crypto";
import { mkdir, open, readFile, unlink } from "fs/promises";
import path from "path";

import { buildStoredFileName, checkFileContent, safeStorageName, type PrivateFileBucket } from "@/lib/files/validation";

export function getUploadRoot() {
  return path.join(process.cwd(), "uploads");
}

export function resolveUploadPath(bucket: PrivateFileBucket, storagePath: string) {
  const bucketRoot = path.resolve(getUploadRoot(), bucket);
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
export async function writeNewFileExclusive(fullPath: string, data: Uint8Array) {
  const handle = await open(fullPath, "wx");
  try {
    await handle.writeFile(data);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(fullPath).catch(() => {});
    throw error;
  }
}

const MAX_NAME_ATTEMPTS = 3;

export async function savePrivateFile(bucket: PrivateFileBucket, folder: string, file: File) {
  // Last line of defence for every upload path: never store a file whose
  // name / contents do not match its declared type.
  const contentProblem = await checkFileContent(file);
  if (contentProblem) throw new Error(contentProblem);
  const scopedFolder = safeStorageName(folder);
  const data = new Uint8Array(await file.arrayBuffer());

  // Each name carries 64 random bits, so two uploads (same file name, same
  // Job Card, same millisecond) can never land on one path; exclusive
  // create guarantees an existing file is never overwritten even then.
  for (let attempt = 1; ; attempt++) {
    const storagePath = `${scopedFolder}/${buildStoredFileName(file.name, randomBytes(8).toString("hex"))}`;
    const fullPath = resolveUploadPath(bucket, storagePath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    try {
      await writeNewFileExclusive(fullPath, data);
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

export async function readPrivateFile(bucket: PrivateFileBucket, storagePath: string) {
  return readFile(resolveUploadPath(bucket, storagePath));
}

export async function deletePrivateFileIfExists(bucket: PrivateFileBucket, storagePath: string) {
  try {
    await unlink(resolveUploadPath(bucket, storagePath));
  } catch {
    // file may already be deleted or never written — safe to ignore
  }
}
