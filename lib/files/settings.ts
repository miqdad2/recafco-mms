import "server-only";

import { prisma } from "@/lib/db/prisma";
import { scanCeiling } from "./upload-scan";
import { effectiveMaxFileBytes } from "@/lib/files/upload-policy";
import { ALLOWED_PRIVATE_FILE_TYPES, MAX_PRIVATE_FILE_SIZE } from "@/lib/files/validation";

export type FileSecuritySettings = {
  maxUploadSizeBytes: number;
  signedUrlExpirySeconds: number;
  allowedFileTypes: string[];
};

export async function getFileSecuritySettings(): Promise<FileSecuritySettings> {
  try {
    const data = await prisma.app_settings.findUnique({
      where: { id: "00000000-0000-0000-0000-000000000001" },
      select: { max_upload_size_mb: true, signed_url_expiry_seconds: true }
    });

    if (!data) throw new Error("app_settings row not found");

    const expiry = Number(data.signed_url_expiry_seconds ?? 300);

    return {
      // Admin Settings chooses the per-file limit, capped at the policy
      // ceiling (lib/files/upload-policy.ts) whatever value is stored.
      maxUploadSizeBytes: Math.min(effectiveMaxFileBytes(data.max_upload_size_mb), scanCeiling()),
      signedUrlExpirySeconds: Math.min(3600, Math.max(60, expiry)),
      allowedFileTypes: [...ALLOWED_PRIVATE_FILE_TYPES]
    };
  } catch {
    return {
      maxUploadSizeBytes: Math.min(MAX_PRIVATE_FILE_SIZE, scanCeiling()),
      signedUrlExpirySeconds: 300,
      allowedFileTypes: [...ALLOWED_PRIVATE_FILE_TYPES]
    };
  }
}
