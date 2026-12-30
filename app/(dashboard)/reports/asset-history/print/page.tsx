import { Fragment } from "react";

import { LocationFilterOptions } from "@/components/reports/location-filter-options";
import { ReportPrintActions } from "@/components/reports/report-print-actions";
import { ReportPrintFilterBar } from "@/components/reports/report-print-filter-bar";
import { ReportPrintShell, type PrintSummaryItem } from "@/components/reports/report-print-shell";
import { locationFilterLabel } from "@/lib/assets/current-location";
import { requirePermission } from "@/lib/auth/context";
import { displayStatus } from "@/lib/display/work-order-labels";
import { getAssetHistory, isOpenJobCard, type ChargeTotals } from "@/lib/reports/asset-history";
import { assetHistoryScreenHref, parseAssetHistoryFilters, type AssetHistoryFilters } from "@/lib/reports/asset-history-filters";
import { ACTIVE_JOB_CARD_STATUSES } from "@/lib/reports/job-card-statuses";
import { formatKwd } from "@/lib/reports/kwd";
import { REPORT_DIVISIONS } from "@/lib/reports/print-reports";
import { formatDate } from "@/lib/utils";

// One row per Job Card with its own charges, a subtotal per asset and the
// report totals. Same filters and same read as the screen report.

// A longer report is refused, never cut short with totals that look complete.
const MAX_JOB_CARDS = 3000;

const FIELD = "w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-[#ED1C24]";
const LABEL = "mb-1 block text-xs font-bold text-[#4B5563]";
const CELL = "border border-[#E5E7EB] p-1 align-top";
const HEAD = `${CELL} bg-gray-50 text-[8.5px] font-bold uppercase text-[#4B5563]`;
const AMOUNT = "whitespace-nowrap text-right tabular-nums";

function dateRangeText({ from, to }: AssetHistoryFilters): string {
  if (from && to) return `${formatDate(from)} – ${formatDate(to)}`;
  if (from) return `From ${formatDate(from)}`;
  return to ? `Up to ${formatDate(to)}` : "All Dates";
}

export default async function AssetRepairHistoryPrintPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context = await requirePermission("reports.view");
  const filters = parseAssetHistoryFilters(await searchParams);
  const { assets, jobCardCount, closedCount, openCount, totals, options, tooMany } = await getAssetHistory(context, filters, MAX_JOB_CARDS);

  const groups = assets.filter((a) => a.jobCards.length > 0);
  const checked = groups.flatMap((a) => a.jobCards.filter((c) => c.charges && c.charges.checks.length > 0));
  const selectedAsset = options.assets.find((a) => a.id === filters.assetId);

  const summary: PrintSummaryItem[] = tooMany
    ? [{ label: "Job Cards", value: jobCardCount, tone: "blue" }]
    : [
        { label: "Job Cards", value: jobCardCount, tone: "blue" },
        { label: "Closed", value: closedCount, tone: "green" },
        { label: "Open", value: openCount, tone: openCount > 0 ? "amber" : "green" },
        { label: "Assets Repaired More Than Once", value: groups.filter((a) => a.jobCards.length > 1).length },
        ...(totals
          ? [
              { label: "Labour Charges (KWD)", value: formatKwd(totals.labour) },
              { label: "Material Charges (KWD)", value: formatKwd(totals.material) },
              ...(totals.notIncluded > 0 ? [{ label: "Issued Material Not Included (KWD)", value: formatKwd(totals.notIncluded), tone: "red" as const }] : []),
              { label: "Job Cards with Incomplete Charges", value: totals.incomplete, tone: totals.incomplete > 0 ? ("red" as const) : ("green" as const) },
            ]
          : []),
      ];

  return (
    <div className="p-4 lg:p-6 print:p-0">
      {/* No grey page background behind the printed report. */}
      <style>{"@media print { body, body *:not(.print-sheet, .print-sheet *) { background: #fff !important; } .print-table tr.print-total-row { break-before: avoid; } }"}</style>
      <ReportPrintActions backHref={assetHistoryScreenHref(filters)} backLabel="Back to Asset Repair History" />

      <ReportPrintFilterBar range={filters.range} from={filters.from} to={filters.to} division={filters.division} divisions={REPORT_DIVISIONS} allowAllDates>
        <div>
          <label htmlFor="rpf-location" className={LABEL}>Current Location</label>
          <select id="rpf-location" name="location" defaultValue={filters.location} className={FIELD}>
            <LocationFilterOptions options={options.locations} selected={filters.location} />
          </select>
        </div>
        <div>
          <label htmlFor="rpf-status" className={LABEL}>Job Card Status</label>
          <select id="rpf-status" name="status" defaultValue={filters.status} className={FIELD}>
            <option value="">All Statuses</option>
            {ACTIVE_JOB_CARD_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="rpf-asset-type" className={LABEL}>Asset Type</label>
          <select id="rpf-asset-type" name="assetType" defaultValue={filters.assetType} className={FIELD}>
            <option value="">All Asset Types</option>
            {options.assetTypes.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="rpf-asset" className={LABEL}>Asset</label>
          <select id="rpf-asset" name="assetId" defaultValue={filters.assetId} className={FIELD}>
            <option value="">All Assets</option>
            {options.assets.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
          </select>
        </div>
      </ReportPrintFilterBar>

      <ReportPrintShell
        reportTitle="Asset Repair History Report"
        orientation="landscape"
        pageNumbers
        generatedBy={context.profile.full_name}
        generatedAtIso={new Date().toISOString()}
        filters={[
          { label: "Current Location", value: locationFilterLabel(filters.location, options.locations) },
          { label: "Date Range", value: dateRangeText(filters) },
          { label: "Job Card Status", value: filters.status ? displayStatus(filters.status) : "All Statuses" },
          { label: "Division", value: filters.division || "All Divisions" },
          ...(filters.assetType ? [{ label: "Asset Type", value: filters.assetType }] : []),
          ...(filters.assetId ? [{ label: "Asset", value: selectedAsset ? `${selectedAsset.code} — ${selectedAsset.name}` : "Asset not found" }] : []),
        ]}
        summary={summary}
        closing={
          !tooMany && jobCardCount > 0 ? (
            <section className="mt-3">
              <h3 className="border-b border-[#E5E7EB] pb-1 text-[10px] font-black uppercase tracking-wide">Report Totals</h3>
              <p className="mt-1.5 flex flex-wrap gap-x-6 gap-y-1 text-[10.5px]">
                <span>Job Cards: <strong>{jobCardCount}</strong></span>
                {totals && <span>Labour Charges: <strong>{formatKwd(totals.labour)} KWD</strong></span>}
                {totals && <span>Material Charges: <strong>{formatKwd(totals.material)} KWD{totals.incomplete > 0 ? " — Incomplete" : ""}</strong></span>}
                {totals && totals.notIncluded > 0 && <strong className="text-[#B45309]">{formatKwd(totals.notIncluded)} KWD not included</strong>}
              </p>
            </section>
          ) : null
        }
        notes={
          "Current Location is where the asset is now, not necessarily where the repair was done." +
          (totals ? " Charges are the final closure amounts for closed Job Cards and the amounts recorded to date for open ones." : "")
        }
      >
        <section className="mt-3">
          <h3 className="print-table-heading border-b border-[#E5E7EB] pb-1 text-[10px] font-black uppercase tracking-wide">
            Repair History ({jobCardCount})
          </h3>
          {tooMany ? (
            <p className="mt-2 text-[11px] font-bold text-[#DC2626]">
              {jobCardCount} Job Cards match, more than one report can show ({MAX_JOB_CARDS}). Choose a shorter period or another filter.
            </p>
          ) : groups.length === 0 ? (
            <p className="mt-1 text-[10px] text-[#6B7280]">No repair history matches the selected filters.</p>
          ) : (
            <table className="print-table mt-1.5 w-full border-collapse text-left text-[9.5px] [&_:is(td,th)]:[overflow-wrap:break-word]!">
              <thead>
                <tr>
                  <th className={HEAD}>Asset</th>
                  <th className={HEAD}>Current Location</th>
                  <th className={HEAD}>Job Card No.</th>
                  <th className={HEAD}>Date</th>
                  <th className={HEAD}>Complaint</th>
                  <th className={HEAD}>Work Done</th>
                  <th className={HEAD}>Status</th>
                  <th className={HEAD}>Closed Date</th>
                  {totals && <th className={`${HEAD} text-right`}>Labour Charges (KWD)</th>}
                  {totals && <th className={`${HEAD} text-right`}>Material Charges (KWD)</th>}
                </tr>
              </thead>
              <tbody>
                {groups.map((a) => (
                  <Fragment key={a.id}>
                    {a.jobCards.map((c) => (
                      <tr key={c.id}>
                        <td className={CELL}>
                          <span className="block whitespace-nowrap font-semibold">{a.code}</span>
                          {a.name}
                          <span className="block text-[8.5px] text-[#6B7280]">{a.type}</span>
                        </td>
                        <td className={CELL}>{a.location}</td>
                        <td className={`${CELL} whitespace-nowrap font-semibold`}>{c.number ?? "Draft"}</td>
                        <td className={`${CELL} whitespace-nowrap`}>{formatDate(c.date)}</td>
                        <td className={CELL}>{c.complaint ?? "—"}</td>
                        <td className={CELL}>{c.workDone ?? "—"}</td>
                        <td className={CELL}>{displayStatus(c.status)}</td>
                        <td className={`${CELL} whitespace-nowrap`}>{c.closedDate ? formatDate(c.closedDate) : "—"}</td>
                        {c.charges && <td className={`${CELL} ${AMOUNT}`}>{formatKwd(c.charges.labour)}</td>}
                        {c.charges && (
                          <td className={`${CELL} ${AMOUNT}`}>
                            {formatKwd(c.charges.material)}
                            {isOpenJobCard(c.status) && <span className="block text-[8.5px] text-[#6B7280]">To date</span>}
                            {c.charges.checks.length > 0 && <span className="block text-[8.5px] font-bold text-[#B45309]">Incomplete</span>}
                            {c.charges.notIncluded > 0 && <NotIncluded amount={c.charges.notIncluded} />}
                          </td>
                        )}
                      </tr>
                    ))}
                    {a.totals && a.jobCards.length > 1 && <TotalRow label={`${a.code} total (${a.jobCards.length} Job Cards)`} totals={a.totals} />}
                  </Fragment>
                ))}
                {totals && <TotalRow label={`Report total (${jobCardCount} Job Card${jobCardCount === 1 ? "" : "s"})`} totals={totals} strong />}
              </tbody>
            </table>
          )}
        </section>

        {checked.length > 0 && (
          <section className="mt-3">
            <h3 className="print-table-heading border-b border-[#E5E7EB] pb-1 text-[10px] font-black uppercase tracking-wide text-[#B45309]">
              Incomplete Charges ({checked.length})
            </h3>
            <p className="print-table-heading mt-1 text-[10px]">The totals above may not be the full cost until these Job Cards are checked.</p>
            <table className="print-table mt-1.5 w-full border-collapse text-left text-[9.5px] [&_:is(td,th)]:[overflow-wrap:break-word]!">
              <thead>
                <tr>
                  <th className={HEAD}>Job Card No.</th>
                  <th className={HEAD}>What to Check</th>
                </tr>
              </thead>
              <tbody>
                {checked.map((c) => (
                  <tr key={c.id}>
                    <td className={`${CELL} whitespace-nowrap font-semibold`}>{c.number ?? "Draft"}</td>
                    <td className={CELL}>{c.charges!.checks.join(". ")}.</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </ReportPrintShell>
    </div>
  );
}

function NotIncluded({ amount }: { amount: number }) {
  return <span className="block text-[8.5px] font-bold text-[#B45309]">{formatKwd(amount)} KWD not included</span>;
}

function TotalRow({ label, totals, strong = false }: { label: string; totals: ChargeTotals; strong?: boolean }) {
  return (
    <tr className={`print-total-row ${strong ? "bg-gray-100 font-black" : "bg-gray-50 font-bold"}`}>
      <td colSpan={8} className={`${CELL} text-right`}>
        {label}
        {totals.incomplete > 0 && <span className="text-[#B45309]"> — incomplete for {totals.incomplete} Job Card{totals.incomplete === 1 ? "" : "s"}</span>}
      </td>
      <td className={`${CELL} ${AMOUNT}`}>{formatKwd(totals.labour)}</td>
      <td className={`${CELL} ${AMOUNT}`}>
        {formatKwd(totals.material)}
        {totals.notIncluded > 0 && <NotIncluded amount={totals.notIncluded} />}
      </td>
    </tr>
  );
}
