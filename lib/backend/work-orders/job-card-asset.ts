import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";

import { extractNoteField } from "@/lib/assets/asset-excel-mapping";
import { createSiteResolver, currentLocationOf } from "@/lib/assets/current-location";
import type { JobCardAssetChoice } from "@/lib/work-orders/job-card-asset";

type Db = PrismaClient | Prisma.TransactionClient;

/** Assets for Edit Job Card's Machine / Asset picker, with where each one is now (same rule as Asset Repair History). */
export async function getJobCardAssetChoices(db: Db, where: Prisma.assetsWhereInput): Promise<JobCardAssetChoice[]> {
  const [assets, sites] = await Promise.all([
    db.assets.findMany({
      where,
      select: {
        id: true, asset_code: true, asset_name: true, brand: true, model: true, category: true, serial_number: true, plate_number: true, chassis_number: true, notes: true, location: true,
        departments: { select: { name: true } },
        asset_movements: { where: { status: "ACTIVE" }, take: 1, select: { asset_location_id: true, to_location: true } },
      },
      orderBy: { asset_code: "asc" },
    }),
    db.asset_locations.findMany({ select: { id: true, name: true } }),
  ]);
  const siteOf = createSiteResolver(sites);
  return assets.map((a) => {
    const assignment = a.asset_movements[0] ?? null;
    const current = currentLocationOf({ location: a.location, departmentName: a.departments?.name ?? null, assignment }, siteOf);
    const location = current.kind === "none" ? "" : current.label;
    return {
      id: a.id,
      code: a.asset_code,
      name: a.asset_name,
      make: [a.brand, a.model].filter(Boolean).join(" "),
      category: a.category.trim(),
      serial: a.serial_number?.trim() ?? "",
      plate: a.plate_number?.trim() ?? "",
      chassis: a.chassis_number?.trim() ?? "",
      fileNo: extractNoteField(a.notes, "File #"),
      location,
      atSite: current.kind === "site",
      ownLocations: [location, a.location, assignment?.to_location, a.departments?.name].filter((l): l is string => Boolean(l?.trim())),
    };
  });
}
