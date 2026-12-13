import "server-only";

import { createReadStream } from "node:fs";
import { createConnection } from "node:net";
import { pipeline } from "node:stream/promises";
import { ATTACHMENT_POLICY, BYTES_PER_MB } from "./upload-policy";
import { UploadProblem } from "./upload-contract";

// The operator certifies the effective scanner limit after testing the engine,
// stream, archive and scan-size settings. Never infer coverage from a TCP port.
export function scanCeiling() {
  const port = Number(process.env.MMS_CLAMD_PORT);
  const mb = Number(process.env.MMS_VERIFIED_SCAN_MB);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(mb) || mb < 1) {
    return process.env.MMS_CLAMD_PORT || process.env.MMS_VERIFIED_SCAN_MB ? 0 : ATTACHMENT_POLICY.largeFileThreshold;
  }
  return Math.min(mb * BYTES_PER_MB, ATTACHMENT_POLICY.maxFileBytesCeiling);
}

export async function scanUpload(file: string, size: number) {
  const unavailable = new UploadProblem("File scan not confirmed. Contact IT, then retry.", 503);
  if (size > scanCeiling()) throw unavailable;
  if (!process.env.MMS_CLAMD_PORT) return;
  const socket = createConnection({ host: "127.0.0.1", port: Number(process.env.MMS_CLAMD_PORT) });
  const timer = setTimeout(() => socket.destroy(unavailable), 90000);
  async function* frames() {
    yield Buffer.from("zINSTREAM\0");
    for await (const chunk of createReadStream(file)) {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(chunk.length);
      yield header;
      yield chunk;
    }
    yield Buffer.alloc(4);
  }
  try {
    const response = new Promise<string>((resolve, reject) => {
      let data = "";
      socket.on("data", chunk => {
        data += chunk.toString();
        if (data.length > 4096) reject(unavailable);
        else if (data.includes("\0")) resolve(data);
      });
      socket.once("error", reject);
      socket.once("close", () => reject(unavailable));
    });
    const [reply] = await Promise.all([response, pipeline(frames(), socket, { end: false })]);
    if (reply.endsWith(" FOUND\0")) throw new UploadProblem("Security scan rejected this file.", 422);
    if (reply !== "stream: OK\0") throw unavailable;
  } catch (error) {
    if (error instanceof UploadProblem) throw error;
    throw unavailable;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
