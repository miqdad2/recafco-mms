import Link from "next/link";

// Shown instead of the form to inventory users who are not Super Admin.
export function OpeningStockNotAllowed({ action }: { action: string }) {
  return (
    <div className="mx-auto w-full max-w-2xl rounded-md border border-[#E5E7EB] bg-white p-6 text-sm text-[#111827] shadow-sm">
      <p className="font-bold">Only a Super Admin can {action}.</p>
      <p className="mt-1">To register a material at zero or receive a delivery, use Add New Material in Inventory Control.</p>
      <Link
        href="/store/offline-inventory"
        className="mt-4 inline-flex min-h-[44px] items-center rounded-md border border-[#D1D5DB] bg-white px-4 text-sm font-bold hover:bg-gray-50"
      >
        Back to Inventory Control
      </Link>
    </div>
  );
}
