import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { PageHeader } from "@/components/ui/page-header";
import { OpeningStockForm } from "@/components/store/opening-stock-form";
import { OpeningStockNotAllowed } from "@/components/store/opening-stock-not-allowed";
import { canAddOpeningStock, getOpeningStockTarget } from "@/lib/backend/store/register-material";
import { requireOfflineInventoryManage } from "@/lib/store/offline-inventory-data";

export default async function AddOpeningStockPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context = await requireOfflineInventoryManage();
  // ?material=<key>: opened from Add New Material for a material that already
  // exists. Other roles see who can do it instead of the form.
  const { material } = (await searchParams) ?? {};
  const key = typeof material === "string" ? material.trim() : "";
  const allowed = canAddOpeningStock(context);
  const target = allowed && key ? await getOpeningStockTarget(context, key) : null;
  if (allowed && key && !target) redirect("/store/offline-inventory?error=permission-denied");

  return (
    <>
      <PageHeader
        title="Add Opening Stock"
        description="Enter existing maintenance materials before system tracking starts."
        actions={
          <Link
            href="/store/offline-inventory"
            className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-bold text-[#111827] hover:bg-gray-50"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            Back to Offline Inventory Control
          </Link>
        }
      />
      <div className="p-4 lg:p-6">
        {allowed ? (
          <OpeningStockForm existing={target} />
        ) : (
          <OpeningStockNotAllowed action="add opening stock" />
        )}
      </div>
    </>
  );
}
