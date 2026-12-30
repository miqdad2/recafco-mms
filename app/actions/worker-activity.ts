"use server";

import { requireUser } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { canViewCosts } from "@/lib/security/permissions";
import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";
import { getWorkerActivityDetail, type WorkerActivityDetail } from "@/lib/work-orders/work-session-totals";

// Worker Activity Manager Hours and Payment Detail Unit 10C, Task 12.
//
// Gated on plain requireUser() — same "read-only, low-sensitivity" rationale
// already documented on getSessionsForAssignmentAction (app/actions/work-
// sessions.ts): this is a read of already-visible hours, not a mutation. Rates
// and amounts are returned to cost viewers only. Any actual correction still goes through the existing, already
// manager-gated editWorkSessionAction/cancelWorkSessionAction (which
// independently re-check the caller's role server-side via assertIsManager)
// — this action never writes anything.
export async function getWorkerActivityDetailAction(workerId: string): Promise<WorkerActivityDetail> {
  const context = await requireUser();
  const detail = await getWorkerActivityDetail(prisma, workerId);
  return canViewCosts(context) ? detail : withoutLaborCosts(detail);
}
