"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { writeAuditLog } from "@/lib/audit/log";
import { requirePermission } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { computeContractStatus } from "@/lib/display/service-contract-status";
import { deletePrivateFileIfExists } from "@/lib/files/local-storage";
import { createSignedFileUrl } from "@/lib/files/signed-url";
import { canManageServiceContracts } from "@/lib/security/permissions";
import { parseServiceContractForm, type ServiceContractField } from "@/lib/assets/service-contract-form";
import { readRecordType, RECORD_WORDING, type RecordType } from "@/lib/assets/service-contract-record";

// Service Contracts & Warranty. Reading needs assets.view. Creating,
// editing and removing files need canManageServiceContracts
// (service_contracts.manage), checked here on every call — hidden buttons
// are not the guard. The upload route enforces the same rule for files.

const MANAGE_DENIED = "You do not have permission to manage Service Contracts or Warranties.";

export type ServiceContractSaveResult =
  | { ok: true; id: string; title: string; replay: boolean }
  | { ok: false; error: string; field?: ServiceContractField };

const uuid = z.string().uuid();

function revalidate(assetId: string) {
  revalidatePath("/assets/service-contracts");
  revalidatePath(`/assets/${assetId}`);
}

async function assetExists(assetId: string) {
  return Boolean(await prisma.assets.findFirst({ where: { id: assetId, deleted_at: null }, select: { id: true } }));
}

/**
 * Create a Service Contract or Warranty. `submissionId` makes a repeated
 * Save (retry, double click, lost response) return the record already
 * created, and is the batch id its attachments upload under.
 */
export async function saveServiceContractAction(formData: FormData, submissionId: string): Promise<ServiceContractSaveResult> {
  // requirePermission may call redirect() — must stay outside try/catch
  const context = await requirePermission("assets.view");
  if (!canManageServiceContracts(context)) return { ok: false, error: MANAGE_DENIED };
  if (!uuid.safeParse(submissionId).success) return { ok: false, error: "Reload the page and try again." };

  const parsed = parseServiceContractForm(formData);
  if (!parsed.ok) return { ok: false, error: parsed.error, field: parsed.field };
  const v = parsed.value;

  try {
    const prior = await prisma.service_contracts.findUnique({
      where: { client_submission_id: submissionId },
      select: { id: true, contract_title: true, created_by: true },
    });
    if (prior) {
      if (prior.created_by !== context.userId) return { ok: false, error: "Reload the page and try again." };
      return { ok: true, id: prior.id, title: prior.contract_title, replay: true };
    }
    if (!(await assetExists(v.asset_id))) return { ok: false, field: "asset_id", error: "Select an existing asset / equipment." };

    const row = await prisma.service_contracts.create({
      data: {
        ...v,
        contract_status: "Active",
        client_submission_id: submissionId,
        created_by: context.userId,
      },
      select: { id: true, contract_title: true },
    });
    await writeAuditLog({
      actorId: context.userId,
      action: "service_contract.created",
      entityType: "service_contract",
      entityId: row.id,
      summary: `${RECORD_WORDING[v.record_type].typeLabel} created`,
      metadata: { assetId: v.asset_id, recordType: v.record_type },
    });
    revalidate(v.asset_id);
    return { ok: true, id: row.id, title: row.contract_title, replay: false };
  } catch (e) {
    // The same submission saved by a parallel request: return that record.
    const raced = await prisma.service_contracts
      .findUnique({ where: { client_submission_id: submissionId }, select: { id: true, contract_title: true, created_by: true } })
      .catch(() => null);
    if (raced && raced.created_by === context.userId) return { ok: true, id: raced.id, title: raced.contract_title, replay: true };
    console.error("Service contract save failed", e instanceof Error ? e.message : e);
    return { ok: false, error: "Save not confirmed. Check your connection and press Save again." };
  }
}

/** Edit a saved record. The asset stays the same: its files are stored in that asset's folder. */
export async function updateServiceContractAction(contractId: string, formData: FormData): Promise<ServiceContractSaveResult> {
  const context = await requirePermission("assets.view");
  if (!canManageServiceContracts(context)) return { ok: false, error: MANAGE_DENIED };
  if (!uuid.safeParse(contractId).success) return { ok: false, error: "Record not found." };

  const existing = await prisma.service_contracts.findFirst({
    where: { id: contractId, deleted_at: null },
    select: { asset_id: true },
  });
  if (!existing) return { ok: false, error: "Record not found." };

  formData.set("asset_id", existing.asset_id);
  const parsed = parseServiceContractForm(formData);
  if (!parsed.ok) return { ok: false, error: parsed.error, field: parsed.field };
  const { asset_id: _assetId, ...changes } = parsed.value;

  const row = await prisma.service_contracts.update({
    where: { id: contractId },
    data: { ...changes, updated_by: context.userId, updated_at: new Date() },
    select: { id: true, contract_title: true },
  });
  await writeAuditLog({
    actorId: context.userId,
    action: "service_contract.updated",
    entityType: "service_contract",
    entityId: contractId,
    summary: `${RECORD_WORDING[changes.record_type].typeLabel} updated`,
    metadata: { recordType: changes.record_type },
  });
  revalidate(existing.asset_id);
  return { ok: true, id: row.id, title: row.contract_title, replay: false };
}

export type ServiceContractAttachment = {
  id: string;
  fileName: string;
  documentType: string;
  remarks: string | null;
  fileSize: number | null;
  uploadedBy: string | null;
  createdAt: string;
  url: string | null;
};

export type ServiceContractDetail = {
  id: string;
  recordType: RecordType;
  assetId: string;
  assetLabel: string;
  contractTitle: string;
  contractNumber: string | null;
  serviceCompany: string;
  contactPerson: string | null;
  phone: string | null;
  email: string | null;
  startDate: string;
  endDate: string;
  renewalDate: string | null;
  serviceFrequency: string;
  scopeOfService: string | null;
  remarks: string | null;
  statusLabel: string;
  statusTone: "green" | "amber" | "red" | "gray";
  daysUntilExpiry: number;
  attachments: ServiceContractAttachment[];
  canEdit: boolean;
  canManageFiles: boolean;
};

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function getServiceContractDetailAction(contractId: string): Promise<ServiceContractDetail | null> {
  const context = await requirePermission("assets.view");
  if (!uuid.safeParse(contractId).success) return null;
  const c = await prisma.service_contracts.findFirst({
    where: { id: contractId, deleted_at: null, assets: { deleted_at: null } },
    include: {
      assets: { select: { asset_code: true, asset_name: true } },
      attachments: {
        orderBy: { created_at: "asc" },
        include: { profiles: { select: { full_name: true } } },
      },
    },
  });
  if (!c) return null;
  const meta = computeContractStatus(c.end_date, c.contract_status);
  return {
    id: c.id,
    recordType: readRecordType(c.record_type),
    assetId: c.asset_id,
    assetLabel: `${c.assets.asset_code} — ${c.assets.asset_name}`,
    contractTitle: c.contract_title,
    contractNumber: c.contract_number,
    serviceCompany: c.service_company,
    contactPerson: c.contact_person,
    phone: c.phone,
    email: c.email,
    startDate: isoDay(c.start_date),
    endDate: isoDay(c.end_date),
    renewalDate: c.renewal_date ? isoDay(c.renewal_date) : null,
    serviceFrequency: c.service_frequency,
    scopeOfService: c.scope_of_service,
    remarks: c.remarks,
    statusLabel: meta.label,
    statusTone: meta.tone,
    daysUntilExpiry: meta.days,
    attachments: await Promise.all(
      c.attachments.map(async (a) => ({
        id: a.id,
        fileName: a.file_name,
        documentType: a.document_type,
        remarks: a.remarks,
        fileSize: a.file_size,
        uploadedBy: a.profiles?.full_name ?? null,
        createdAt: a.created_at.toISOString(),
        url: await createSignedFileUrl("asset-files", a.file_path),
      }))
    ),
    canEdit: canManageServiceContracts(context),
    canManageFiles: canManageServiceContracts(context),
  };
}

export async function deleteServiceContractAttachmentAction(attachmentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const context = await requirePermission("assets.view");
  if (!canManageServiceContracts(context)) {
    await writeAuditLog({
      actorId: context.userId,
      action: "file.delete_denied",
      entityType: "service_contract",
      entityId: uuid.safeParse(attachmentId).success ? attachmentId : null,
      summary: "Service contract / warranty file removal denied",
      metadata: { reason: "missing service_contracts.manage" },
    });
    return { ok: false, error: MANAGE_DENIED };
  }
  if (!uuid.safeParse(attachmentId).success) return { ok: false, error: "File not found." };

  // The file must belong to a live record on a live asset, and its stored
  // path must sit in that asset's folder (where the upload route put it).
  const attachment = await prisma.service_contract_attachments.findFirst({
    where: { id: attachmentId, service_contracts: { deleted_at: null, assets: { deleted_at: null } } },
    select: { id: true, file_path: true, file_name: true, service_contract_id: true, asset_id: true, document_type: true },
  });
  if (!attachment) return { ok: false, error: "File not found. It may already have been removed." };
  if (!attachment.file_path.startsWith(`${attachment.asset_id}/`)) {
    console.error("Service contract attachment path outside its asset folder", attachment.id);
    return { ok: false, error: "This file cannot be removed here. Contact the system administrator." };
  }

  await prisma.service_contract_attachments.delete({ where: { id: attachment.id } });
  await deletePrivateFileIfExists("asset-files", attachment.file_path);
  await writeAuditLog({
    actorId: context.userId,
    action: "file.deleted",
    entityType: "service_contract",
    entityId: attachment.service_contract_id,
    summary: `Deleted ${attachment.document_type} file from service contract / warranty`,
    metadata: { fileName: attachment.file_name, bucket: "asset-files" },
  });
  revalidate(attachment.asset_id);
  return { ok: true };
}
