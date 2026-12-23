import { CostVisibilityGuard } from "@/components/ui/cost-visibility-guard";
import { PageHeader } from "@/components/ui/page-header";
import { requirePermission } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { getJobCardCostTotalsBulk } from "@/lib/work-orders/job-card-cost-summary";

export default async function FinanceReportsPage() {
  const context = await requirePermission("finance.reports.view");
  const [purchases, workOrders] = await Promise.all([
    prisma.purchase_requests.findMany({
      select: { estimated_total: true, status: true }
    }),
    prisma.work_orders.findMany({
      where: { deleted_at: null },
      select: { id: true, total_labor_cost: true, total_material_cost: true, status: true }
    })
  ]);
  const purchaseTotal = (purchases ?? []).reduce((sum, row) => sum + Number(row.estimated_total ?? 0), 0);
  // Same Total Job Card Cost as Cost Reports and the Job Card print
  // (getJobCardCostTotalsBulk): direct labor + material + indirect.
  const costsById = await getJobCardCostTotalsBulk(workOrders);
  const maintenanceTotal = Math.round(workOrders.reduce((sum, row) => sum + (costsById.get(row.id)?.totalCost ?? 0), 0) * 1000) / 1000;
  return (
    <>
      <PageHeader title="Finance Reports" description="Cost report foundation for maintenance and purchase workflows." />
      <div className="grid gap-4 p-4 md:grid-cols-2 lg:p-6">
        <section className="rounded-md border bg-white p-5 shadow-sm"><p className="text-sm text-[#4B5563]">Purchase estimated total</p><p className="mt-2 text-3xl font-black text-[#ED1C24]"><CostVisibilityGuard context={context}>{purchaseTotal.toFixed(3)}</CostVisibilityGuard></p></section>
        <section className="rounded-md border bg-white p-5 shadow-sm"><p className="text-sm text-[#4B5563]">Maintenance work order total</p><p className="mt-2 text-3xl font-black text-[#111827]"><CostVisibilityGuard context={context}>{maintenanceTotal.toFixed(3)}</CostVisibilityGuard></p></section>
      </div>
    </>
  );
}
