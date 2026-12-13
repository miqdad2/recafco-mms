import { ATTACHMENT_POLICY, BYTES_PER_MB, checkAttachmentFile } from "./upload-policy";
import { checkFileContent } from "./validation";

export const WIZARD_FILE_BUDGET = ATTACHMENT_POLICY.maxBatchBytes;

export const FILE_TOO_LARGE = "This file is too large. Please choose a smaller file.";
export const UPLOAD_FAILED = "Couldn't upload this file. Try again.";

// Metadata alone cannot distinguish two camera photos with the same name.
// Compare only possible duplicates, in bounded chunks even on HTTP LANs.
async function sameFile(a: File, b: File) {
  if (a.name !== b.name || a.size !== b.size) return false;
  for (let i = 0; i < a.size; i += BYTES_PER_MB) {
    const [left, right] = await Promise.all([a, b].map(f => f.slice(i, i + BYTES_PER_MB).arrayBuffer()));
    const bytes = new Uint8Array(right);
    if (!new Uint8Array(left).every((v, j) => bytes[j] === v)) return false;
  }
  return true;
}

export async function selectAttachments(
  current: readonly File[], incoming: File[],
  limits: { count: number; total: number; perFile: number }
) {
  const accepted: File[] = [];
  const errors: string[] = [];
  let total = current.reduce((sum, f) => sum + f.size, 0);
  for (const file of incoming) {
    if (current.length + accepted.length >= limits.count) {
      errors.push("Please remove a file before adding another.");
      break;
    }
    try {
      const problem = !file.size ? "This file is empty." :
        file.size > Math.min(limits.perFile, ATTACHMENT_POLICY.maxFileBytesCeiling) ? FILE_TOO_LARGE :
        checkAttachmentFile(file, { maxFileBytes: limits.perFile }) ?? await checkFileContent(file);
      if (problem) {
        errors.push(problem === FILE_TOO_LARGE && incoming.length === 1 ? problem : `${file.name}: ${problem}`);
        continue;
      }
      let duplicate = false;
      for (const previous of [...current, ...accepted]) {
        if (await sameFile(previous, file)) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) errors.push(`${file.name} is already selected.`);
      else if (total + file.size > limits.total) {
        errors.push(`${file.name} could not be added. Please remove a file or choose a smaller one.`);
      } else {
        accepted.push(file);
        total += file.size;
      }
    } catch {
      errors.push(`${file.name} could not be read. Choose the file again.`);
    }
  }
  return { accepted, errors };
}
