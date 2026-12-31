import { redirect } from "next/navigation";

import { requireAssetEdit } from "@/lib/auth/context";

// Edit Asset is a dialog over the asset's own page; this address leads to it.
export default async function EditAssetPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAssetEdit();
  redirect(`/assets/${encodeURIComponent((await params).id)}?edit_asset=1`);
}
