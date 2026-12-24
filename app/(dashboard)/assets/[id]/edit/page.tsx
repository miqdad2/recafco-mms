import { SimpleAssetForm } from "@/components/assets/simple-asset-form";
import { BackLink } from "@/components/ui/back-link";
import { PageBreadcrumb } from "@/components/ui/page-breadcrumb";
import { PageHeader } from "@/components/ui/page-header";
import { requireAssetManage } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { DOCUMENT_MANAGED_EXPIRY_MESSAGE, documentManagedExpiryFields } from "@/lib/backend/assets/documents";

export default async function EditAssetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<Record<string, string | undefined>> }) {
  const context = await requireAssetManage();
  // New Asset Popup and Add Asset Type Unit 10G.38, Task 8: Super Admin and
  // Maintenance Manager may add new asset types; every other role keeps
  // dropdown-selection only.
  const canAddAssetType = context.role?.slug === "super_admin" || context.role?.slug === "maintenance_manager";
  const { id } = await params;
  const sp = (await searchParams) ?? {};
  // Asset Document Renewal: a date kept by a current uploaded document is
  // changed through Renew Document, not here (server guard in upsertAssetAction).
  const managed = await documentManagedExpiryFields(prisma, id);
  const [rawAsset, assetTypeRows] = await Promise.all([
    prisma.assets.findUnique({ where: { id } }),
    prisma.assets.findMany({
      where: { deleted_at: null },
      select: { category: true },
      distinct: ["category"],
      orderBy: { category: "asc" },
    }),
  ]);
  const assetTypes = assetTypeRows.map((r) => r.category);
  const asset = rawAsset ? {
    id: rawAsset.id,
    asset_code: rawAsset.asset_code,
    asset_name: rawAsset.asset_name,
    category: rawAsset.category,
    department_id: rawAsset.department_id,
    location: rawAsset.location,
    assigned_operator_driver: rawAsset.assigned_operator_driver,
    model: rawAsset.model,
    model_year: rawAsset.model_year,
    serial_number: rawAsset.serial_number,
    plate_number: rawAsset.plate_number,
    chassis_number: rawAsset.chassis_number,
    engine_number: rawAsset.engine_number,
    purchase_date: rawAsset.purchase_date?.toISOString() ?? null,
    warranty_expiry_date: rawAsset.warranty_expiry_date?.toISOString() ?? null,
    registration_expiry_date: rawAsset.registration_expiry_date?.toISOString() ?? null,
    insurance_expiry_date: rawAsset.insurance_expiry_date?.toISOString() ?? null,
    current_kilometer_reading: rawAsset.current_kilometer_reading?.toNumber() ?? null,
    current_running_hours: rawAsset.current_running_hours?.toNumber() ?? null,
    status: rawAsset.status,
    next_service_date: rawAsset.next_service_date?.toISOString() ?? null,
    next_service_kilometer: rawAsset.next_service_kilometer?.toNumber() ?? null,
    next_service_running_hours: rawAsset.next_service_running_hours?.toNumber() ?? null,
    notes: rawAsset.notes,
    condition: rawAsset.condition,
    criticality: rawAsset.criticality,
    remarks: rawAsset.remarks,
  } : null;

  return (
    <>
      <PageHeader
        title="Edit Asset"
        description="Update this asset's details."
        breadcrumb={
          <PageBreadcrumb items={[{ label: "Assets & Equipment", href: "/assets" }, { label: "Edit Asset" }]} />
        }
        actions={<BackLink href={`/assets/${id}`} label="Back to Asset Details" />}
      />
      <div className="p-4 lg:p-6">
        {sp.error === "expiry-managed-by-document" ? (
          <p role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{DOCUMENT_MANAGED_EXPIRY_MESSAGE}</p>
        ) : null}
        <SimpleAssetForm asset={asset} assetTypes={assetTypes} canAddAssetType={canAddAssetType} registrationManagedByDocument={managed.registration} />
      </div>
    </>
  );
}
