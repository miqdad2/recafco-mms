import { PageHeader } from "@/components/ui/page-header";
import { PageBackButton } from "@/components/layout/page-back-button";
import { AutoRefresh } from "@/components/auto-refresh";
import { RealtimeRefresh } from "@/components/realtime/realtime-refresh";
import { WorkerProfilesView } from "@/components/admin/worker-profiles-view";
import { requirePermission } from "@/lib/auth/context";
import { canViewCosts as canViewCostsForContext, isManagerRole } from "@/lib/security/permissions";
import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";
import { listWorkerProfiles, stripSalaryForNonManager } from "@/lib/backend/workers/service";

// Work Assignment and Worker Profiles Foundation Unit 7, Task 3. Reuses
// work_orders.assign (see lib/backend/workers/service.ts for why) — no new
// permission was added for this unit.
//
// Worker Rate Visibility and Data Entry Lockdown Unit 10F.4, Task 1/2: this
// page itself was previously reachable and fully editable by anyone holding
// work_orders.assign (Data Entry included) — the Worker Activity page only
// ever hid its OWN link into here, never gated this destination. Data Entry
// still needs the page (it can still create a worker profile), but no
// longer sees the Hourly Rate column or the Edit/Deactivate/Reactivate
// actions — server-side enforcement lives in
// lib/backend/workers/service.ts's assertCanEditWorkerProfile, not here.
export default async function WorkerProfilesPage() {
  const context = await requirePermission("work_orders.assign");
  const canViewCosts = canViewCostsForContext(context);
  const canManageWorkerProfiles = isManagerRole(context);
  // Worker Salary Breakdown and Manager Labor Cost View Unit 10G.41B, Task
  // 10: strip the salary breakdown out of the actual data sent to a Data
  // Entry browser, not just out of what worker-profiles-view.tsx renders.
  const listed = (await listWorkerProfiles()).map((w) => stripSalaryForNonManager(w, canManageWorkerProfiles));
  // A Manager who edits profiles needs the real rate in the form.
  const workers = canViewCosts || canManageWorkerProfiles ? listed : withoutLaborCosts(listed);

  return (
    <>
      <AutoRefresh intervalMs={20000} />
      <RealtimeRefresh watch={["worker_profile."]} />
      <PageHeader
        title="Worker Profiles"
        description="Maintenance workers available for Internal Team assignment — Supervisors, Technicians, and Helpers/Labor. These do not need a system login."
        actions={<PageBackButton />}
      />
      <div className="p-4 lg:p-6">
        <WorkerProfilesView workers={workers} canViewCosts={canViewCosts} canManageWorkerProfiles={canManageWorkerProfiles} />
      </div>
    </>
  );
}
