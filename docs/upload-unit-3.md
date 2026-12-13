# RECAFCO MMS upload improvement, Unit 3

13 December 2026 · Local review · Uncommitted changes on top of `851e33e`

## Screen behavior

The shared selector checks the administrator's current setting when it opens. The local setting is **10 MB per file**, with a 25 MB policy ceiling. Excel imports keep their existing controls and limits.

| Screen | Selection and submission |
|---|---|
| Job Card Step 5 | 20 files, 59.5 MB combined. Optional descriptions stay with files across Back, Next, removal and review. The six-step form sends one request with its existing submission ID. Progress covers that request. |
| Materials Request wizard | 20 files, 59.5 MB combined. Categories, descriptions and camera capture remain available. Review reads the original indexed fields. |
| Daily Activity closure | 20 files, 200 MB combined. Optional custom types keep the existing suggestions. The modal sends files sequentially before requesting closure and reports attachment errors separately. |
| Job Card Attachments and Materials Request details | One file or camera photo per action with the existing category and parent ID. |
| Technician job and asset documents | One file per action. The original role, assignment and status guards remain in place. |
| Purchase documents | One replacement per quotation, invoice or delivery note slot. |
| Store receipt | One optional file or camera photo when a related Job Card is selected. |

The two creation wizards still share a 60 MB request with other fields. The file budget reserves 512 KB for those fields and multipart headers. A request with unusually large non-file data can still exceed the transport limit.

## Validation and accessibility

- Pick files together, add more, drop files or use the camera where offered. Names, sizes, type icons, readiness, counts, totals and removal controls appear before submission.
- The selector checks file size, MIME type, extension and signature using the existing policy. Same-name, same-size candidates are compared by bytes. Distinct contents remain selectable even with identical timestamps.
- Rejected files stay out of the form. A rejected replacement requires confirmation before the old selection can be submitted. The server rechecks uploads. Safe validation messages flow through existing error feedback.
- Keyboard actions, labelled groups, status announcements, alerts, visible focus, wrapping names and 44 px selection controls support narrow screens. Documents are never opened automatically.
- Authorization, download routes, storage, parent creation order and transaction handling are unchanged. No new migrations, settings changes, production activity or PM2 actions.

## Verification

Local Next.js build served on loopback against `recafco_upload_test`. The isolated database retains test fixtures for review.

- Database connectivity, ESLint, TypeScript and Next.js production build passed. The build generated 77 of 77 static pages.
- Unit tests passed 359 of 359 across 96 suites, with zero skipped. Four new tests cover duplicates, count limits, exact and excessive file and aggregate sizes, invalid content and unsupported formats.
- Playwright regression passed 1 of 1. The Job Card wizard exercised keyboard selection, incremental additions, drag and drop, removal, same-name files, descriptions, validation errors, Back and Next, and width checks at 320, 768, 1024 and 1440 px. Two intercepted multipart submissions carried the expected files and same ID after a simulated validation error.
- Separate local Chromium checks passed 9 of 9. Asset, Job Card detail, Materials Request detail, receipt, closure, Materials Request wizard, purchase, assigned technician and Data Entry asset view-only checks passed. Tests included 10 MB accepted, 10 MB plus one byte rejected, replacement confirmation, 20 of 21 files accepted, and a 20th file visible on review. Reviewed mobile and desktop selector screenshots.
- A separate live local API test created a Job Card without attachments and replayed its ID. The server returned the same record. Browser tests checked form contents and permission-dependent UI without writing attachment bytes to the shared upload directory. No full file persistence cycle or exhaustive role matrix was run.

## Boundaries and Unit 4

Browser checks covered Chromium, including simulated narrow viewports. Physical mobile camera use, assistive technology and other browser engines were not tested. The selector relies on modern browser support for assigning a FileList through DataTransfer. Navigation within a mounted wizard preserves files. Reloading the page requires reselecting them.

For independent uploads, first deploy and verify the existing upload-ID migration in each intended environment, then expose its nullable UUID fields through Prisma. Authorize every upload against its parent and actor, validate each file server-side, enforce the aggregate policy across the batch, and only acknowledge an existing ID for the same parent and uploader. Keep the parent submission ID separate from file IDs. Reconcile failures without recreating the parent. Per-file progress, retries, resumable transfers and background uploads remain outside this unit.

## Changed files

| Files | Purpose |
|---|---|
| `components/files/attachment-upload-fields.tsx`, `components/files/private-file-panel.tsx` | Shared selector and single-file panel |
| `lib/files/attachment-selection.ts` (new), `lib/files/attachment-constants.ts` | Selection, comparison and limits |
| `components/work-orders/work-order-wizard.tsx`, `components/work-orders/daily-activity-closure-modal.tsx` | Job Card creation and closure |
| `components/store/parts-request-wizard.tsx`, `components/store/receive-material-form.tsx` | Request and receipt forms |
| `app/(dashboard)/maintenance/work-orders/[id]/page.tsx`, `app/(dashboard)/store/parts-requests/[id]/page.tsx`, `app/(dashboard)/purchase/requests/[id]/page.tsx` | Detail controls and purchase replacement guidance |
| `app/actions/files.ts` | Surface safe validation reasons |
| `tests/unit/attachment-selection.test.ts`, `tests/e2e/attachment-selection.spec.ts` (both new) | Boundary and Job Card browser regressions |
| `context/architecture.md`, `context/ui-context.md`, `context/progress-tracker.md`, `docs/upload-unit-3.md` (new report) | Project context and review notes |

The login redesign, its prior progress entry and the pre-existing generated `next-env.d.ts` change are outside this file list. Nothing was staged or committed.
