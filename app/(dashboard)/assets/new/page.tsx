import { redirect } from "next/navigation";

import { requireAssetEdit } from "@/lib/auth/context";

// Add Asset is a dialog over the register; this address leads to it.
export default async function NewAssetPage() {
  await requireAssetEdit();
  redirect("/assets?new_asset=1");
}
