import { AddNewMaterialForm } from "@/components/store/add-new-material-form";
import { canStartMaterialReceipt } from "@/lib/backend/general-inventory-requests/service";
import { requireOfflineInventoryManage } from "@/lib/store/offline-inventory-data";
import { canCorrectInventoryCosts, canViewCosts } from "@/lib/security/permissions";
import { canAddOpeningStock } from "@/lib/backend/store/register-material";
import { listInventoryCategories } from "@/lib/backend/store/material-master";

// The same form as the Inventory Control popup; the form brings its own title
// so title and actions stay visible while it scrolls.
export default async function AddNewMaterialPage() {
  const context = await requireOfflineInventoryManage();
  const categories = await listInventoryCategories();

  return (
    <div className="p-3 sm:p-4 lg:p-6">
      <AddNewMaterialForm
        canViewCosts={canViewCosts(context)}
        canEnterCost={canCorrectInventoryCosts(context)}
        canReceive={canStartMaterialReceipt(context)}
        canAddOpeningStock={canAddOpeningStock(context)}
        categories={categories}
      />
    </div>
  );
}
