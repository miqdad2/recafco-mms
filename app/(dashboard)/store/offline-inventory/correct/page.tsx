import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { InventoryCorrectionView } from "@/components/store/inventory-correction-view";
import { OpeningStockNotAllowed } from "@/components/store/opening-stock-not-allowed";
import { PageHeader } from "@/components/ui/page-header";
import { getCorrectionPage } from "@/lib/backend/store/inventory-corrections";
import { isInventorySuperAdmin } from "@/lib/backend/store/material-master";
import { requireOfflineInventoryManage } from "@/lib/store/offline-inventory-data";

export default async function CorrectInventoryPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const context = await requireOfflineInventoryManage();
  const { material } = (await searchParams) ?? {};
  const key = typeof material === "string" ? material.trim() : "";
  const allowed = isInventorySuperAdmin(context);
  const data = allowed && key ? await getCorrectionPage(context, key) : null;
  if (allowed && !data) redirect("/store/offline-inventory");

  return (
    <>
      <PageHeader
        title="Correct Inventory"
        description={data ? `${data.material.name}${data.material.itemCode ? `, ${data.material.itemCode}` : ""}` : "Fix a mistake in the stock records of one material."}
        actions={
          <Link href="/store/offline-inventory" className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 text-sm font-bold text-[#111827] hover:bg-gray-50">
            <ArrowLeft className="h-4 w-4" aria-hidden />
            Back to Inventory Control
          </Link>
        }
      />
      <div className="p-4 lg:p-6">{data ? <InventoryCorrectionView key={data.material.key} data={data} /> : <OpeningStockNotAllowed action="correct inventory" />}</div>
    </>
  );
}
