import { getCurrentUserContext } from "@/lib/auth/context";
import { ATTACHMENT_POLICY } from "@/lib/files/upload-policy";
import { independentUpload } from "@/lib/files/independent-upload";
import { attachmentRequest, UploadProblem } from "@/lib/files/upload-contract";
import { isSameOriginRequest } from "@/lib/security/same-origin";

export const runtime = "nodejs";

// This application runs in one Node process. DB locks also protect retries
// crossing process boundaries, but these load limits are process local.
const limits = new Map<string, { started: number; count: number; active: number }>();
let active = 0, large = 0;
function enter(userId: string, size: number) {
  const heavy = size > ATTACHMENT_POLICY.largeFileThreshold;
  const slots = heavy ? 2 : 1;
  const now = Date.now();
  for (const [id, entry] of limits) if (!entry.active && now - entry.started >= 60000) limits.delete(id);
  const row = limits.get(userId) ?? { started: now, count: 0, active: 0 };
  limits.set(userId, row);
  if (row.active + slots > 2 || active >= 4 || (heavy && large >= 2) || ++row.count > 60) {
    throw new UploadProblem("Upload limit reached. Wait a minute and retry this file.", 429);
  }
  active++;
  row.active += slots;
  if (heavy) large++;
  return () => { row.active -= slots; if (heavy) large--; active--; };
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    if (!isSameOriginRequest(request)) throw new UploadProblem("Request refused.", 403);
    const actor = await getCurrentUserContext();
    if (!actor) throw new UploadProblem("Sign in again to continue.", 401);
    release = enter(actor.userId, Number(request.headers.get("content-length")));
    const encoded = request.headers.get("x-attachment");
    let metadata: unknown;
    try {
      if (encoded && encoded.length < 12000) metadata = JSON.parse(decodeURIComponent(encoded));
    } catch { /* invalid metadata */ }
    const parsed = attachmentRequest.safeParse(metadata);
    if (!parsed.success) throw new UploadProblem("Check the file name, attachment type and description.");
    return Response.json(await independentUpload(request, actor, parsed.data));
  } catch (error) {
    if (error instanceof UploadProblem) return Response.json({ error: error.message }, { status: error.status });
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC") return Response.json({ error: "Server storage is full. Contact IT, then retry this file." }, { status: 507 });
    console.error("Attachment request failed", code ?? "unknown");
    return Response.json({ error: "Could not confirm this upload. Retry the same file." }, { status: 503 });
  } finally {
    release?.();
  }
}
