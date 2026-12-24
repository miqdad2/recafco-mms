import Link from "next/link";
import { redirect } from "next/navigation";

import { ExportButton } from "@/components/reports/export-button";
import { ReportFilterPanel } from "@/components/reports/report-filter-panel";
import { ReportSummaryGrid } from "@/components/reports/report-summary-card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { requireUser } from "@/lib/auth/context";
import { canViewCosts, getCostReport, getFilterOptions, parseReportFilters } from "@/lib/reports/data";
import { LABOR_REVIEW_NOTE, MATERIAL_REVIEW_NOTE, UNPRICED_MATERIAL_NOTE } from "@/lib/reports/job-card-cost-columns";

export default async function CostReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const context = await requireUser();
  if (!canViewCosts(context)) redirect("/dashboard?error=cost-permission-denied");
  const rawParams = await searchParams;
  const filters = parseReportFilters(rawParams);
  const [options, report] = await Promise.all([getFilterOptions(), getCostReport(filters)]);
  const params = new URLSearchParams(Object.entries(rawParams).flatMap(([key, value]) => Array.isArray(value) ? value.map((item) => [key, item]) : value ? [[key, value]] : []));
  const s = report.stats;

  return (
    <>
      <PageHeader title="Cost Reports" description="Permission-protected cost visibility for labor, materials, purchase cost, departments, assets, monthly trend, and top used parts." actions={<ExportButton kind="costs" searchParams={params} />} />
      <div className="space-y-5 p-4 lg:p-6">
        <ReportFilterPanel filters={filters} options={options} includeCosts />
        {/* Every Job Card's total is its print / Closure Review "Final Job
            Card Cost": direct labor + material + indirect
            (lib/reports/job-card-cost-columns.ts). */}
        <ReportSummaryGrid cards={[
          { label: "Total Job Card cost", value: s.totalCost.toFixed(3), tone: "red" },
          { label: "Direct labor", value: s.laborCost.toFixed(3), tone: "blue" },
          { label: "Material", value: s.materialCost.toFixed(3), tone: "amber" },
          { label: "Indirect", value: s.indirectCost.toFixed(3), tone: "gray" },
          { label: "Purchase cost", value: s.purchaseCost.toFixed(3), tone: "green" }
        ]} />
        <div className="space-y-1 text-sm text-[#4B5563]">
          <p>
            Direct labor = worker time <strong className="text-[#111827]">{s.workerLaborCost.toFixed(3)} KWD</strong> ({`${s.workerLaborHours} h`}, at each Job Card&apos;s rates)
            {" + "}old labor lines <strong className="text-[#111827]">{s.legacyLaborLinesCost.toFixed(3)} KWD</strong>.
          </p>
          <p>
            Material = issued from inventory <strong className="text-[#111827]">{s.inventoryMaterialCost.toFixed(3)} KWD</strong>
            {" + "}old material lines <strong className="text-[#111827]">{s.legacyMaterialLinesCost.toFixed(3)} KWD</strong>.
            {" "}Issued material is priced at its last known unit cost, as on the Job Card print (no cost is recorded at the moment of issue).
          </p>
          <p>Indirect is the Job Card indirect cost setting, added once per Job Card. Purchase cost is not part of the Job Card total.</p>
        </div>
        {s.laborReviewCount > 0 ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {s.laborReviewCount} Job Card{s.laborReviewCount === 1 ? " has" : "s have"} both worker time and old labor lines.
            Their old labor lines ({s.legacyLaborNotAdded.toFixed(3)} KWD) are shown but not added to the totals — check for duplicate labor.
          </p>
        ) : null}
        {s.materialReviewCount > 0 ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {s.materialReviewCount} Job Card{s.materialReviewCount === 1 ? " has" : "s have"} both issued inventory and old material lines.
            Their old material lines ({s.legacyMaterialNotAdded.toFixed(3)} KWD) are shown but not added to the totals — check for duplicate material.
          </p>
        ) : null}
        {s.unpricedMaterialLines > 0 ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {s.unpricedMaterialLines} material line{s.unpricedMaterialLines === 1 ? " has" : "s have"} no known cost and {s.unpricedMaterialLines === 1 ? "is" : "are"} not included in the material totals, so those totals are incomplete.
          </p>
        ) : null}
        <div className="grid gap-5 xl:grid-cols-3">
          <MoneyGroup title="Cost by Department" rows={report.byDepartment} />
          <MoneyGroup title="Monthly Cost Trend" rows={report.monthlyTrend} />
          <MoneyGroup title="Top Expensive Assets" rows={report.topExpensiveAssets} />
        </div>
        <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
          <h2 className="text-lg font-bold">Job Card Cost Detail</h2>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[1400px] text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase text-[#4B5563] [&_th]:whitespace-nowrap">
                <tr>
                  <th className="px-3 py-2">WO</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2">Asset</th>
                  <th className="px-3 py-2">Department</th>
                  <th className="px-3 py-2">Hours</th>
                  <th className="px-3 py-2">Worker Time</th>
                  <th className="px-3 py-2">Old Labor</th>
                  <th className="px-3 py-2">Direct Labor</th>
                  <th className="px-3 py-2">Issued Material</th>
                  <th className="px-3 py-2">Old Material</th>
                  <th className="px-3 py-2">Material</th>
                  <th className="px-3 py-2">Indirect</th>
                  <th className="px-3 py-2">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB] [&_td.num]:whitespace-nowrap">
                {report.rows.length ? report.rows.map((wo) => {
                  const department = Array.isArray(wo.departments) ? wo.departments[0] : wo.departments;
                  const asset = Array.isArray(wo.assets) ? wo.assets[0] : wo.assets;
                  return (
                    <tr key={wo.id}>
                      <td className="px-3 py-2"><Link className="font-bold text-[#ED1C24]" href={`/maintenance/work-orders/${wo.id}`}>{wo.work_order_number}</Link></td>
                      <td className="whitespace-nowrap px-3 py-2">{String(wo.date_of_order ?? "").slice(0, 10)}</td>
                      <td className="px-3 py-2">{asset ? `${asset.asset_code} - ${asset.asset_name}` : "-"}</td>
                      <td className="px-3 py-2">{department?.name ?? "-"}</td>
                      <td className="num px-3 py-2">{wo.worker_labor_hours}</td>
                      <td className="num px-3 py-2">{wo.worker_labor_cost}</td>
                      <td className="num px-3 py-2">
                        {wo.legacy_labor_lines_cost}
                        {wo.labor_cost_review ? <span className="mt-0.5 block text-xs text-amber-700" title={LABOR_REVIEW_NOTE}>Not added — check</span> : null}
                      </td>
                      <td className="num px-3 py-2">{wo.labor_cost}</td>
                      <td className="num px-3 py-2">
                        {wo.inventory_material_cost}
                        {wo.unpriced_material_lines > 0 ? <span className="mt-0.5 block text-xs text-amber-700" title={UNPRICED_MATERIAL_NOTE}>{wo.unpriced_material_lines} unpriced</span> : null}
                      </td>
                      <td className="num px-3 py-2">
                        {wo.legacy_material_lines_cost}
                        {wo.material_cost_review ? <span className="mt-0.5 block text-xs text-amber-700" title={MATERIAL_REVIEW_NOTE}>Not added — check</span> : null}
                      </td>
                      <td className="num px-3 py-2">{wo.material_cost}</td>
                      <td className="num px-3 py-2">{wo.indirect_cost}</td>
                      <td className="num px-3 py-2 font-bold">{wo.total_cost}</td>
                    </tr>
                  );
                }) : <tr><td className="px-3 py-4" colSpan={13}><EmptyState title="No cost records found" message="No matching work order costs are available for the selected filters." /></td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  );
}

function MoneyGroup({ title, rows }: { title: string; rows: Array<{ label: string; value: number }> }) {
  return (
    <section className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
      <h2 className="font-bold">{title}</h2>
      <div className="mt-3 space-y-2">
        {rows.length ? rows.slice(0, 8).map((row) => <div key={row.label} className="flex justify-between gap-3 text-sm"><span className="text-[#4B5563]">{row.label}</span><span className="font-bold">{row.value.toFixed(3)}</span></div>) : <EmptyState title="No cost summary" message="There are no matching costs for this summary." />}
      </div>
    </section>
  );
}
