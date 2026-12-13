# Large attachment revision to Unit 4

Local verification only · 13 December 2026

This revision supersedes the transport, capacity and verification sections in [Unit 4](upload-unit-4.md). The parent creation, authorization, idempotency, retry, workflow and migration rules in that report still apply. No migration was needed for the new limits. Production readiness is **unverified**.

## Limits and transport

- One raw POST per attachment. The admin integer setting now permits 1–100 MB. The selector reads the same effective setting used on the server. The default remains 10 MB. The application labels binary MiB as MB. Twenty files and 500 MiB per batch. Single slots remain single. Excel data imports keep their independent 10 MiB limit.
- Next.js 16.2.7 proxy body cloning can truncate a matching request. Only the exact attachment route skips that matcher. It independently authenticates, checks origin and destination, requires a positive known Content-Length and rejects encoded bodies. The Next.js proxy and Server Action limits remain 60 MB. Legacy storage rejects files over 25 MiB.
- Large means over 25 MiB. A large file occupies both user slots. Up to two different employees can send large files concurrently. Four total transfers per process, 60 starts per user per minute. Excess requests fail with 429. The tab schedules in selection order. The server reads for up to 270 seconds and scans for up to 90 seconds. XHR times out after 390 seconds. Retry resends the complete file with its original ID. No background transfer or range resume.
- The handler hashes and counts incoming chunks while awaiting writes to an exclusively created random .part file in uploads/.staging. The primary application never builds a whole-file array. The signature check reads 2 KiB. ZIP-based Office files also require an Office directory with the expected entries and a maximum 2 MiB central directory. Unusual ZIP64, encrypted or macro-bearing documents may be rejected. These checks do not certify the entire document.
- Validation and scanning occur outside the database transaction. Under the existing locks a same-volume hard link publishes the complete file without replacement. The attachment and receipt commit together. Staging is unlinked on completion or failure. Once per hour on incoming uploads the server sweeps generated staging files over one hour old. A crash after publishing but before commit can leave an unlinked final path. Reconcile against database links before deleting anything. Protected downloads stream from an open handle after entity checks.
- The admission check reserves 5 GiB plus four 100 MiB transfers. This is an initial floor, not a volume quota. Other processes can consume space during a transfer. Monitor actual free space. Keep staging and final folders on the same private NTFS volume and restrict write access to trusted service identities.

## Scanner and release gates

With neither scanner variable set, the previous 25 MiB ceiling still applies. Invalid or partial configuration blocks uploads. Set MMS_CLAMD_PORT to a local-only clamd port and MMS_VERIFIED_SCAN_MB to the maximum size actually verified by the operator. The lower of the admin, scanner and 100 MiB ceilings wins. Every configured upload must receive an explicit clean INSTREAM reply. Errors, limit responses, timeouts and detections fail closed. A configured but unavailable service can still leave the advertised maximum visible.

Before enabling larger uploads, verify the actual engine, signature updates, stream limit, individual and expanded scan limits, limit-exceeded alerts, encryption handling, memory and timeout with representative documents. A scanner that silently skips files is unsuitable. The application cannot independently confirm engine configuration. The local test protocol fixture provides no malware detection.

Verify production Caddy request limits and header forwarding on this route only, streaming without request buffering, body and upstream deadlines, Node request timeouts, service account ACLs, and PM2 memory and shutdown behavior. Run one process unless limits are coordinated between processes. Test on a staging equivalent alongside representative load. Confirm database and private file backups and test a restore. Each full batch adds about 0.49 GiB before backup copies. Ten per day add about 146 GiB in 30 days. Agree retention and cleanup for superseded documents, receipts, abandoned staging and uncertain commits. No automatic historical purge was introduced.

## Local results

- Windows 10.0.26300, Node 24.17.0, 15.79 GiB total RAM. Snapshots showed 2.21 GiB available before and 3.18 GiB during tests. The workspace volume had 84.5 GiB free before testing and 83.3 GiB during the first full run. Test data is under playwright/.cache/unit4-<UUID> in the workspace and recafco_upload_test. The verifier restores the prior setting and deletes its sessions but retains test files and fixture records. Both local database settings were checked at 10 MB with inventory check disabled after the run.
- Run `npm run build -- --webpack`, then `node --env-file=.env scripts/verify-independent-uploads.mjs` on the migrated disposable copy. Only its loopback server and simulated scanner are started. The restart test terminates only its own child. Ordinary `npm run build` failed twice in Turbopack resolving the existing Google Inter font. The webpack production build passed 78/78. Database connectivity, ESLint, TypeScript and 366 unit tests passed.
- Seven generated single-page PDFs totaling exactly 500 MiB passed. A second profile simultaneously uploaded another 80 MiB. SHA-256 was compared against actual disk files and database links. Three 100 MiB protected downloads also matched. The extra byte per file and an additional attachment above the aggregate limit were refused. The first run took 20.878 seconds including file generation, scanner simulation, disk verification and downloads. This is a loopback functional load test, not a sustained throughput guarantee.

| Size in MiB | Elapsed including verification |
|---|---|
| 10 | 432 ms |
| 25 | 1,171 ms |
| 80 × 2 concurrent | 4,141 ms |
| 85 | 2,398 ms |
| 100, three individual runs | 3,128 / 3,378 / 4,276 ms |

The Next.js process was sampled every 50 ms. RSS increased from 159 to 253 MiB peak, heap used from 55 to 78 MiB and external memory from 4 to 78 MiB. These values exclude Chromium, the test client, database and real antivirus costs. Independent peaks are not additive. Sampling may miss transient allocations.

Four Chromium tests passed, including the actual selector and 100 MiB XHR, rejection at one extra byte, an induced one-millisecond XHR timeout, full retry, lost response, refresh, navigation and parent duplicate prevention. Smaller workflow regression checks covered permissions, receipt, closure, replacement, assets, historical downloads and deletion. A partial request produced a staging file before the body finished. Disconnect cleanup and forced test server termination followed by restart, a simulated aged partial and successful retry passed. Disk exhaustion used injected ENOSPC. Scanner detection and error replies were simulated. Real malware scanning, Caddy, PM2, backup capacity, production free resources and sustained shared-host load remain unverified.

A second integration run passed in 24.991 seconds with RSS from 158 to 261 MiB, heap from 56 to 76 MiB and external memory from 4 to 78 MiB. It also verified a genuine Excel attachment and rejected a ZIP missing the required Office workbook entry.

## Files changed in this revision

See [the preceding review](upload-unit-4.md) for the full parent workflow changes. The existing login work is excluded.

- `app/(dashboard)/admin/settings/page.tsx`
- `app/api/attachments/route.ts`
- `app/api/files/[bucket]/[...path]/route.ts`
- `components/files/attachment-upload-fields.tsx`
- `components/files/upload-queue.tsx`
- `context/architecture.md`
- `context/progress-tracker.md`
- `context/ui-context.md`
- `docs/upload-large-files.md`
- `docs/upload-unit-4.md`
- `lib/files/independent-upload.ts`
- `lib/files/local-storage.ts`
- `lib/files/settings.ts`
- `lib/files/upload-client.ts`
- `lib/files/upload-policy.ts`
- `lib/files/upload-scan.ts`
- `lib/files/upload-stage.ts`
- `lib/files/validation.ts`
- `proxy.ts`
- `scripts/upload-memory.cjs`
- `scripts/verify-independent-uploads.mjs`
- `tests/e2e/attachment-selection.spec.ts`
- `tests/unit/attachment-selection.test.ts`
- `tests/unit/upload-policy.test.ts`
- `tests/unit/upload-queue.test.ts`
