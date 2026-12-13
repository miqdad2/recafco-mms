# RECAFCO MMS independent attachments

> The [large attachment revision](upload-large-files.md) supersedes the limits, transport, storage, scanner and verification details below.

Unit 4 review · 13 December 2026 · Local working tree on top of `851e33e` and the uncommitted Unit 3 selectors

## What employees see

| Screen | Saving and recovery |
|---|---|
| Job Card wizard | Six steps. Step 5 accepts files and descriptions. Review sends only the parent fields with the existing submission ID. The saved card number and file results appear together. Retry sends only the selected file. |
| Materials Request wizard | The parent is saved under the Job Card activity lock. The wizard shows its number before transferring files. Replaying the submission returns the same request and does not repeat creation notifications. |
| Job Card and Materials Request details, technician job and assets | Select a batch with individual categories. Done and refresh reloads the list, without sending another upload. |
| Daily Activity | Upload completion files first. Retry or explicitly skip each unresolved file. Request Closure is a separate action. Leaving the dialog does not undo files already stored. |
| Purchase | One file per quotation, invoice or delivery note slot. A late retry cannot restore a replaced document. |
| Store receipt | Save the movement, then attach one proof to its related Job Card. Retry does not post stock again. A receipt without a related Job Card cannot receive a file. |

Each tab schedules at most two transfers. The queue shows count, size, per-file status and XHR upload percentages where available. 100% means the bytes were sent. The file is marked Uploaded only after server confirmation. Stop transfer aborts the request, but a concurrent commit can still win. Retry checks the original ID. Skip makes the decision explicit and never deletes saved files.

## Service and permissions

- `POST /api/attachments` accepts one file as the raw body and validated metadata in `X-Attachment`. The server checks same origin, session, destination and permission before reading, then rechecks the destination in the write transaction. It does not accept storage paths. The file limit comes from Admin Settings (10 MB locally, 25 MB ceiling). The selector and database-backed batch guard enforce 20 files and 200 MB. The global Next.js 60 MB limit is unchanged.
- The process allows two active transfers per profile, eight total and 60 attempts per profile per minute. Clients time out at 150 seconds. The server stops reading after 120 seconds. A known content length is required. The request reader counts bytes and hashes file contents and metadata as chunks arrive. Validation buffers one bounded file per active request and checks extension, MIME and signature. Disk writes use streams, exclusive creation, random names and a 64 MiB free-space reserve. Memory use includes framework buffers and transient copies.
- Job creation requires the original creator, exact submission ID, Job Card visibility and current management permission. Materials Request creation requires the original creator, matching submission ID, a visible Job Card and current create or manage permission. Receipt proof requires the creator's matching RECEIVED movement and inventory-management authority. These paths expire 30 minutes after the database creation timestamp. This window is a Unit 4 implementation choice. Normal attachment tabs retain their own upload and destination requirements. No roles or permissions changed.
- Normal Job Card uploads require file permission plus management or an assigned technician with update rights on an Assigned or In Progress job. Materials Request uploads require file permission plus store/approval authority or authorized ownership. Asset uploads require asset management and file permission. Purchase uploads require file permission plus purchase management or finance approval. Protected downloads and deletion still use the existing handlers.
- PostgreSQL advisory locks serialize competing IDs and batch totals. An upload receipt binds the authenticated actor, parent, kind, batch, path and SHA-256 fingerprint. A replay verifies the actual link and file before acknowledging it. Deletion and slot replacement invalidate the old link. Receipts remain as duplicate protection. Audit and applicable notification calls run after the first commit only.

## Recovery and limitations

The tab stores per-user metadata in session storage, including file names, descriptions and stable IDs. It does not store file bytes, passwords or tokens. The wizard records the pending submission before the parent request and can look up its saved ID without creating a new record. After refresh, use Recover files and select the original files. If confirmation was lost, retry the same file to reconcile the result. If creation has expired, use the regular attachment screen when permitted or ask a manager. When storage is disabled or the tab is closed, the in-memory files and recovery list may be lost. Check the saved record first.

There is no background transfer, cloud storage, byte-range resume or automatic retry. In-progress uploads stop on navigation. A later selection must match the original name and size. The server compares content fingerprints for committed IDs. Browsers without usable session storage still support retries in the open screen.

Partial disk writes are removed. On failed persistence, the server reacquires the upload lock and checks for a committed receipt before unlinking only the path it created. If the database is unreachable during that check, it leaves the file for reconciliation and logs the ID. A process crash between file creation and database commit can also leave unlinked bytes. Replacement does not physically remove earlier purchase documents. No automatic orphan cleanup or historical receipt purge was introduced.

## Verification

- 364 of 364 unit tests passed with `npm run test:unit`. The disk-full test injected ENOSPC during an actual partial write and verified removal. No disk was deliberately filled.
- `node --env-file=.env scripts/verify-independent-uploads.mjs` ran against the local build with isolated files and `recafco_upload_test`. All seven integration groups passed. The runner temporarily raised the disposable setting to 25 MB. Both databases were checked afterwards at 10 MB with inventory check disabled. Fixtures and corresponding test files remain under the disposable database and ignored `playwright/.cache/unit4-<uuid>` directories. Allow at least 200 MB per full run plus overhead and the storage reserve.
- Integration checks included two employees, concurrent identical retries producing one physical file and link, changed bytes, wrong owner or parent, creation-only permission, unassigned technician denial, invalid signature, a historical null ID, protected download, forced database failure and cleanup, deletion, replacement, stale replay, asset persistence, linked receipt and closure gating. Eight 25 MB files were read back and compared byte for byte at 200 MB total. Excess size and count were rejected.
- Three of three Chromium Playwright tests passed. Double-clicking Job Card creation, losing one response out of 20, retrying, replaying Materials Request creation, stopping a transfer, navigating away, refreshing and reselecting tested recovery. Keyboard selection, drag and drop, descriptions, wizard navigation and mobile through desktop widths were checked. Network faults were simulated by browser interception. No physical phone, screen reader or real network outage was tested.
- Database check, Prisma validation, lint, TypeScript and local production build passed (78 static pages). Prisma generation used a hash-verified byte-identical copy of the Windows engine because the normal DLL was locked. No service was restarted.

## Deployment and Unit 5

No deployment, PM2 restart, production migration, production data change, commit or push was performed. The original development database is still on its pre-upload schema. **Use a migrated database before running this working tree.** Back up PostgreSQL and the private upload directory together. Review and apply these migrations in sequence in a controlled release.

1. `20261213000000_attachment_client_upload_id` adds the nullable unique Job Card and Materials Request file IDs.
2. `20261213010000_independent_uploads` adds a nullable Materials Request submission ID, a nullable asset upload ID and the shared receipt table. Existing rows need no synthetic IDs. Purchase slots and receipt proof use the shared receipt table.

Generate the matching Prisma client in a clean build directory. Use a single server with persistent private disk, sufficient free space, matching database and file backups, and proxy support for origin, content-length, metadata headers and upload timeouts. Leave `MMS_UPLOAD_TEST_DIR` unset outside isolated tests. Roll back application code first if necessary. Preserve the additive columns and receipts after real uploads have started. The old Unit 2 rollback script alone is unsafe with Unit 4 data.

Unit 5 should reconcile receipts with live links and files, define retention and operator recovery for uncertain commits, verify backup restoration and monitor throughput, free space, rate limits and expired creation windows. Test physical devices, assistive technology and Windows reverse-proxy timeouts before rollout. Multiple server processes would need shared rate/concurrency accounting and a storage design review.

## Files in the review

The following list includes files shared with the uncommitted Unit 3 work. The separate login redesign and existing generated `next-env.d.ts` change are excluded.

- `app/(dashboard)/assets/[id]/page.tsx`
- `app/(dashboard)/maintenance/work-orders/[id]/page.tsx`
- `app/(dashboard)/purchase/requests/[id]/page.tsx`
- `app/(dashboard)/store/parts-requests/[id]/page.tsx`
- `app/(dashboard)/technician/jobs/[id]/page.tsx`
- `app/actions/files.ts`
- `app/actions/offline-inventory.ts`
- `app/actions/phase4.ts`
- `app/api/attachments/route.ts`
- `components/files/attachment-upload-fields.tsx`
- `components/files/private-file-panel.tsx`
- `components/files/record-upload.tsx`
- `components/files/upload-queue.tsx`
- `components/files/upload-recovery.tsx`
- `components/layout/app-layout.tsx`
- `components/store/parts-request-wizard.tsx`
- `components/store/receive-material-form.tsx`
- `components/work-orders/daily-activity-closure-modal.tsx`
- `components/work-orders/job-card-created-success-dialog.tsx`
- `components/work-orders/work-order-wizard.tsx`
- `context/architecture.md`
- `context/progress-tracker.md`
- `context/ui-context.md`
- `docs/upload-unit-4.md`
- `lib/backend/parts-requests/repository.ts`
- `lib/backend/parts-requests/service.ts`
- `lib/backend/work-orders/job-card-creation.ts`
- `lib/files/attachment-constants.ts`
- `lib/files/attachment-selection.ts`
- `lib/files/independent-upload.ts`
- `lib/files/local-storage.ts`
- `lib/files/upload-access.ts`
- `lib/files/upload-client.ts`
- `lib/files/upload-contract.ts`
- `prisma/migrations/20261213010000_independent_uploads/migration.sql`
- `prisma/schema.prisma`
- `scripts/verify-independent-uploads.mjs`
- `tests/e2e/attachment-selection.spec.ts`
- `tests/unit/attachment-selection.test.ts`
- `tests/unit/upload-queue.test.ts`

