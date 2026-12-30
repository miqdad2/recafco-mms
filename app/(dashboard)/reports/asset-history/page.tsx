import Link from "next/link";
import { AlertTriangle, Printer } from "lucide-react";

import { LocationFilterOptions } from "@/components/reports/location-filter-options";
import { ReportSummaryGrid } from "@/components/reports/report-summary-card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { requirePermission } from "@/lib/auth/context";
import { getAssetHistory } from "@/lib/reports/asset-history";
import { assetHistoryPrintHref, parseAssetHistoryFilters } from "@/lib/reports/asset-history-filters";
import { REPORT_DIVISIONS } from "@/lib/reports/print-reports";
import { ACTIVE_JOB_CARD_STATUSES } from "@/lib/reports/job-card-statuses";
import { formatKwd } from "@/lib/reports/kwd";
import { formatDate } from "@/lib/utils";

const FIELD = "h-9 w-44 rounded border border-[#E5E7EB] px-3 text-sm";
const ACTION = "inline-flex items-center whitespace-nowrap rounded border border-[#E5E7EB] px-2.5 py-1 text-xs font-bold transition hover:bg-gray-50";

export default async function AssetRepairHistoryPage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context = await requirePermission("reports.view");
  const filters = parseAssetHistoryFilters(await searchParams);
  const { assets, jobCardCount, totals, options } = await getAssetHistory(context, filters);

  // Assets with open Job Cards first, then the most Job Cards.
  const sorted = [...assets].sort((a, b) => b.open - a.open || b.jobCards.length - a.jobCards.length);
  const withOpen = assets.filter((a) => a.open > 0).length;

  return (
    <>
      <PageHeader
        title="Asset Repair History"
        description="View complete repair history by asset or machine."
        actions={
          <Link
            href={assetHistoryPrintHref(filters)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
          >
            <Printer className="h-4 w-4" aria-hidden="true" />
            Print Report
          </Link>
        }
      />

      <div className="space-y-5 p-4 lg:p-6">
        <form method="GET" className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Current Location">
              <select name="location" defaultValue={filters.location} className={FIELD}>
                <LocationFilterOptions options={options.locations} selected={filters.location} />
              </select>
            </Field>
            <Field label="Asset Type">
              <select name="assetType" defaultValue={filters.assetType} className={FIELD}>
                <option value="">All asset types</option>
                {options.assetTypes.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Asset">
              <select name="assetId" defaultValue={filters.assetId} className={FIELD}>
                <option value="">All assets</option>
                {options.assets.map((a) => <option key={a.id} value={a.id}>{a.code} – {a.name}</option>)}
              </select>
            </Field>
            <Field label="Division">
              <select name="division" defaultValue={filters.division} className={FIELD}>
                <option value="">All divisions</option>
                {REPORT_DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </Field>
            <Field label="From">
              <input type="date" name="dateFrom" defaultValue={filters.from} className={FIELD} />
            </Field>
            <Field label="To">
              <input type="date" name="dateTo" defaultValue={filters.to} className={FIELD} />
            </Field>
            <Field label="Job Card Status">
              <select name="status" defaultValue={filters.status} className={FIELD}>
                <option value="">All statuses</option>
                {ACTIVE_JOB_CARD_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </Field>
            <button type="submit" className="h-9 rounded bg-[#111827] px-4 text-sm font-bold text-white hover:bg-[#2B2B2B]">
              Apply
            </button>
            <a href="/reports/asset-history" className="inline-flex h-9 items-center rounded border border-[#E5E7EB] px-4 text-sm font-bold text-[#4B5563] hover:bg-gray-50">
              Clear
            </a>
          </div>
        </form>

        <ReportSummaryGrid
          cards={[
            { label: "Assets", value: assets.length, tone: "blue" },
            { label: "Total Job Cards", value: jobCardCount, tone: "blue" },
            { label: "Assets with Open Job Cards", value: withOpen, tone: withOpen > 0 ? "amber" : "green" }
          ]}
        />

        {totals && totals.incomplete > 0 && (
          <p role="status" className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Charges are incomplete for {totals.incomplete} Job Card{totals.incomplete === 1 ? "" : "s"}, so the totals below may not be the full cost.
              {totals.notIncluded > 0 && <> <strong>{formatKwd(totals.notIncluded)} KWD not included.</strong></>}{" "}
              Select <strong>Charges</strong> on a marked asset to see why.
            </span>
          </p>
        )}

        <section className="rounded-md border border-[#E5E7EB] bg-white shadow-sm">
          <div className="border-b border-[#E5E7EB] px-5 py-3">
            <h2 className="text-sm font-bold text-[#111827]">Asset Repair History</h2>
            <p className="text-xs text-[#4B5563]">
              {sorted.length} asset{sorted.length !== 1 ? "s" : ""}. Current Location is where the asset is now, not necessarily where it was repaired.
              {totals && " Charges are final for closed Job Cards and to date for open ones."}
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm [&_:is(td,th)]:[overflow-wrap:break-word]!">
              <thead className="bg-gray-50 text-xs font-bold uppercase tracking-wide text-[#4B5563]">
                <tr>
                  <th className="px-3 py-2.5">Asset</th>
                  <th className="px-3 py-2.5">Current Location</th>
                  <th className="px-3 py-2.5">Asset Type</th>
                  <th className="px-3 py-2.5 text-right">Job Cards</th>
                  {totals && <th className="px-3 py-2.5 text-right">Labour Charges (KWD)</th>}
                  {totals && <th className="px-3 py-2.5 text-right">Material Charges (KWD)</th>}
                  <th className="px-3 py-2.5">Last Repair</th>
                  <th className="px-3 py-2.5 text-right">Open</th>
                  <th className="px-3 py-2.5 text-right">Waiting Materials</th>
                  <th className="px-3 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]">
                {!sorted.length && (
                  <tr>
                    <td colSpan={totals ? 10 : 8} className="px-4 py-8">
                      <EmptyState title="No assets found" message="No asset matches these filters. Change them or select Clear." />
                    </td>
                  </tr>
                )}
                {sorted.map((asset) => (
                  <tr key={asset.id} className="hover:bg-gray-50">
                    <td className="px-3 py-2.5">
                      <span className="block whitespace-nowrap font-bold text-[#ED1C24]">{asset.code}</span>
                      <span className="text-xs text-[#111827]">{asset.name}</span>
                    </td>
                    <td className="px-3 py-2.5 text-[#111827]">{asset.location}</td>
                    <td className="px-3 py-2.5 text-xs text-[#4B5563]">{asset.type}</td>
                    <td className={`px-3 py-2.5 text-right font-bold ${asset.jobCards.length > 5 ? "text-amber-600" : "text-[#111827]"}`}>{asset.jobCards.length}</td>
                    {asset.totals && <td className="px-3 py-2.5 text-right tabular-nums">{asset.jobCards.length ? formatKwd(asset.totals.labour) : "—"}</td>}
                    {asset.totals && (
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        {asset.jobCards.length ? formatKwd(asset.totals.material) : "—"}
                        {asset.totals.incomplete > 0 && (
                          <span className="block whitespace-nowrap text-xs font-bold text-amber-700">
                            Incomplete ({asset.totals.incomplete})
                            {asset.totals.notIncluded > 0 && <span className="block">{formatKwd(asset.totals.notIncluded)} KWD not included</span>}
                          </span>
                        )}
                      </td>
                    )}
                    <td className="whitespace-nowrap px-3 py-2.5 text-xs text-[#4B5563]">{asset.lastRepair ? formatDate(asset.lastRepair) : "—"}</td>
                    <td className={`px-3 py-2.5 text-right ${asset.open > 0 ? "font-bold text-amber-700" : "text-[#9CA3AF]"}`}>{asset.open || "—"}</td>
                    <td className={`px-3 py-2.5 text-right ${asset.waiting > 0 ? "font-bold text-orange-700" : "text-[#9CA3AF]"}`}>{asset.waiting || "—"}</td>
                    <td className="px-3 py-2.5">
                      <div className="flex gap-2">
                        <Link href={`/assets/${asset.id}`} className={ACTION}>Asset</Link>
                        <Link href={`/maintenance/work-orders?assetId=${asset.id}`} className={ACTION}>Job Cards</Link>
                        {asset.totals && asset.jobCards.length > 0 && (
                          <Link href={assetHistoryPrintHref({ ...filters, assetId: asset.id })} className={ACTION}>Charges</Link>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              {totals && sorted.length > 0 && (
                <tfoot className="border-t-2 border-[#E5E7EB] bg-gray-50 font-bold text-[#111827]">
                  <tr>
                    <td className="px-3 py-2.5" colSpan={3}>Total{totals.incomplete > 0 ? " (incomplete)" : ""}</td>
                    <td className="px-3 py-2.5 text-right">{jobCardCount}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatKwd(totals.labour)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {formatKwd(totals.material)}
                      {totals.notIncluded > 0 && <span className="block whitespace-nowrap text-xs text-amber-700">{formatKwd(totals.notIncluded)} KWD not included</span>}
                    </td>
                    <td colSpan={4} />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </section>
      </div>
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs font-bold text-[#4B5563]">
      {label}
      {children}
    </label>
  );
}
