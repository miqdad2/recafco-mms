# RECAFCO MMS · Unit 5 integration and regression review

13 December 2026 · Local working tree · **Release blocked pending infrastructure verification**

Read with [Unit 3](upload-unit-3.md), [Unit 4](upload-unit-4.md) and [large attachments](upload-large-files.md). The last policy supersedes earlier limits. No deployment, PM2 operation, production access, commit or push. The existing login layout, anniversary, connection note, password field and submission changes were reviewed and left intact. No changes to numbering, inventory calculations, permission grants, build scripts or migration definitions.

## Module results

All nine screens use AttachmentUploadFields, UploadQueue and the same raw POST /api/attachments transport. The five record panels use RecordUpload, with PrivateFilePanel providing the technician, asset and purchase layout. Creation and closure use dedicated orchestration. The original server actions remain for compatibility.

| Module | Local evidence |
|---|---|
| New Job Card | Six-step wizard. Parent submitted without files. Double click and replay retained one parent. With one lost upload response, 19 of 20 confirmed before retry and 20 of 20 afterwards. A refresh recovered the original number and file ID. |
| Job Card Attachments | Added from the tab, checked the ledger and disk, reloaded and downloaded. A cancelled transfer left 20 existing links. Reselecting after navigation added only the intended 21st lifetime attachment in a separate batch. A batch itself refused file 21. Deletion removed its file and blocked late replay. |
| Technician | Unassigned upload denied and download returned 404. The same user with a disposable Assigned job and matching assignment uploaded and read the stored file through the technician page. |
| Daily Activity | A failed attachment disabled Request Closure. Retry persisted the file, then enabled a separate decision. Cancelled the dialog and verified the stored proof. The upload test deliberately did not finalize closure. |
| Materials Request creation | Replayed the creation POST, interrupted a file and retried the same ID. Verified one request, the correct Job Card association and stored bytes. |
| Materials Request details | Uploaded from a Requested fixture and retrieved the file after reload. Approve was disabled for a selection and enabled after confirmation. Status stayed Requested. |
| Asset | Checked 10 MB before changing only the disposable setting. Uploaded at the 100 MB policy, reloaded and downloaded. Replaying the same ID produced one document. |
| Purchase | One invoice slot. Selection and upload failure blocked approval. Retry persisted the replacement and left finance approval pending. The previous URL returned 404. A stale retry could not restore it. |
| Store receipt | One actual receipt movement and one linked proof. Read proof bytes on disk. Second proof rejected. Movement rows for that reference were identical before and after the rejected upload. |

Detail-panel checks compared inventory evidence through a deterministic snapshot of part balances, offline movement rows and inventory movement count. No snapshot difference occurred and the Job Card number stayed fixed. Directly prepared fixture records and state changes in disposable databases are not end-to-end exercises of assignment or purchase creation.

## Integration fixes and authorization

- The record panels now reflect assignment, active technician status, upload rights and Materials Request ownership. The endpoint also checks Materials Request visibility. No general file permission was granted. A creation-only manager succeeded on the original submission and was denied a general upload. A 31-minute-old creation was rejected. The bounded window is 30 minutes.
- One local selection on the active detail page and unresolved recovery entries block corresponding detail actions in that tab. The guards cover Job Card workflow controls, closure review, Daily Activity, Materials Request approval and purchase decisions. Ordinary server authorization and workflow validation still apply. A browser-only selection cannot block a second employee or another tab. There is no global approval lock.
- The protected route checks current purchase paths as well as entity permissions. Replaced bytes remain private for retention review. Non-admin asset checks exclude soft-deleted assets. Downloads stream with no-store and nosniff. Authentication, wrong actor, wrong parent, reused ID with changed bytes, invalid signature, invalid Office ZIP, concurrent duplicate, revoked URL and forced database rollback were exercised.
- The selector gets the effective limit from the server on mount. Server checks run for each upload. A settings change while the screen is already open may require refresh. Asset, Item Code and Opening Stock Excel import paths still reference the separate 10 MiB policy. An Excel document attachment is a different workflow.

## Verification evidence

### Real services and files

- Windows, Node 24.17.0, Next.js 16.2.7, local PostgreSQL, Chromium, private local disk, streamed downloads and real authentication sessions. All file-producing checks used isolated directories under playwright/.cache/unit4-<UUID>. The local runner creates short-lived test sessions for profile checks and removes them afterwards. The wizard specs log in through the browser. The disposable records and isolated bytes remain for inspection. No development or production database setting was changed. The verifier restored recafco_upload_test to 10 MB and inventory check remained disabled.
- Ran `node --env-file=.env scripts/verify-independent-uploads.mjs` after the normal production build. Four of four attachment Playwright specs passed. The additional runner exercised the five record panels, closure, receipt and APIs. Browser checks included keyboard selection, visible focus, drag and drop, mobile and desktop widths, announcements, observed nonzero progress, timeouts and retries. Axe-core 4.12.0 found zero WCAG 2.0/2.1 A/AA violations in the selected-file and completed queue regions on each of the five record panels. This was scoped testing, not a full-site accessibility audit.
- Real transfers were 10, 25, 80, 85, 100, 100 and 100 MiB in one 500 MiB batch, plus 80 MiB from another profile concurrently. Verified database links, file sizes and SHA-256 on disk, plus the three full-size downloads. Oversized single and aggregate requests were rejected. The browser rejected 100 MiB plus one byte, then uploaded exactly 100 MiB after a forced timeout. Holding a 100 MiB request blocked another transfer by that profile with HTTP 429. The per-minute limit also returned 429.
- The measured batch phase took 40.978 seconds including generation, hash checks and downloads under concurrent local test load. Next process RSS rose from 167 to a sampled peak of 269 MiB, heap from 57 to 85 MiB, external memory from 4 to 76 MiB. Samples every 50 ms exclude browser, database, scanner and other processes. No production sizing claim.
- `npm run db:check`, Prisma validation and migration status succeeded against the disposable database. All 63 migrations were recorded. On two fresh copies from the pre-upload local dump, `prisma migrate deploy` applied only 20261213000000_attachment_client_upload_id and 20261213010000_independent_uploads. No schema edits in Unit 5. Legacy null upload IDs remained readable.
- `npm run test:unit` passed 366/366. `npm run lint`, a separate ESLint check for the ignored verification script and `npm run typecheck` passed. `npm run test:integration` initially reported 136 passed, 3 failed and 2 skipped on both recafco_upload_test and recafco_unit5_regression_test. Material Master assumed an existing Filter 5 (PCS) and an uncoded zero-balance material with received history. On recafco_unit5_fixtures_test, a new restore with one Filter 5 receipt and one matched receipt and issue for a separate material, the unchanged suite reported **139 passed, 0 failed, 2 skipped** out of 141. The two counted skips need external spreadsheets. Two additional opt-in suites for the final 275-row reconciliation and 13 held cases were also disabled. This fixture dependency remains for runs on an unprepared copy.

### Simulations and limits of evidence

- The local loopback clamd protocol fixture checked framing and returned clean, detected and error replies. Closing that listener proved a real connection failure produced 503, zero receipt and no staged file. Real antivirus scanning remains unverified.
- Playwright injected failed requests, lost responses and a one-millisecond XHR timeout. A real client disconnect and termination of only the isolated Next child tested partial writes and restart. The stranded staging timestamp was aged for the cleanup test. ENOSPC was injected during an actual partial write. No disk was filled. A forced database conflict tested rollback cleanup.
- The tests exercised the attachment-specific browser suite and project unit and database integration commands. Unrelated browser suites, physical-device tests, real reverse proxy, production services and backups were outside this local verification.

## Build investigation

The Inter declaration in components/layout/app-layout.tsx already exists at 851e33e. The upload diff only adds the recovery provider around the main content. The previous failure occurred inside Next.js 16.2.7 Turbopack's generated Google font module with a query resolution error. A minimal two-file application using the exact Inter call without MMS code compiled. Two normal local `npm run build` runs also succeeded, including the revised code, generating 78/78 static pages. No webpack override, package change or font change was needed for Unit 5. This does not establish a unique cause. Google font fetching is network-dependent and an intermittent response, cache or resolver issue remains possible. If reproducible in the release environment, capture the font response and resolver versions and test a pinned licensed local Inter equivalent with visual review. Do not silently change bundlers.

## Risks and Unit 6 checklist

1. Verify real antivirus coverage before enabling more than 25 MiB. The current no-scanner fallback is capped at 25 MiB. Set MMS_CLAMD_PORT and MMS_VERIFIED_SCAN_MB only after validating the local-only clamd service, current signatures, stream, file, archive and expanded scan limits, encrypted document handling, limit alerts and 90-second deadline. A clean protocol reply cannot prove the engine processed every byte. The simulator is not a scanner.
2. Review the actual Caddy config, service account and PM2 instance count. None was available for production verification. Check body and header limits, origin forwarding and timeouts through the real proxy. Next.js Server Actions and proxy remain at 60 MB. The raw route alone avoids proxy cloning. Check the 270-second read and 390-second client limits on slow links. The browser retries the full file after interruption. Refresh requires reselecting bytes. Closing a tab can lose recovery metadata. No background or resumable transfer.
3. Validate private NTFS permissions and same-volume hard-link support. The local uploads ACL included the workstation user, SYSTEM, administrators and two modify grants. This is not a production ACL audit. Keep uploads and .staging outside public routes. Admission requires 5 GiB plus 400 MiB free. Check volume growth, peak RAM, scanner load and shared-server headroom. Limits are process-local, four transfers overall, at most two large, two small or one large per profile, 60 starts per minute. Multiple workers require coordination.
4. The repository's scripts/backup-db.ps1 backs up PostgreSQL only. Schedule and restore-test synchronized private file and database backups before release. Set retention for replaced files, upload receipts and backups. Verify crash reconciliation for files published before commit and incomplete cleanup during outages. Staging sweeps run on incoming traffic, not on a timer while idle.
5. Verify migration status, backup and rollback rehearsal in staging. Apply Unit 2 then Unit 4 only in a separately authorized release. Generate the matching Prisma client and leave MMS_UPLOAD_TEST_DIR unset. Keep the current admin setting until capacity and scanner checks pass. Test genuine production-like documents, physical mobile devices, screen readers, slow links and simultaneous employees through staging. Obtain explicit change approval and verify deployment afterwards.

## Files changed in Unit 5

- `app/(dashboard)/maintenance/work-orders/[id]/page.tsx`
- `app/(dashboard)/purchase/requests/[id]/page.tsx`
- `app/(dashboard)/store/parts-requests/[id]/page.tsx`
- `app/(dashboard)/technician/jobs/[id]/page.tsx`
- `app/api/files/[bucket]/[...path]/route.ts`
- `components/files/attachment-upload-fields.tsx`
- `components/files/record-upload.tsx`
- `components/files/upload-recovery.tsx`
- `components/work-orders/daily-activity-closure-modal.tsx`
- `components/work-orders/review-approve-closure-button.tsx`
- `context/architecture.md`
- `context/progress-tracker.md`
- `context/ui-context.md`
- `docs/upload-unit-5.md`
- `lib/files/upload-access.ts`
- `scripts/verify-independent-uploads.mjs`
- `tests/e2e/attachment-selection.spec.ts`
