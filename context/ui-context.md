# UI Context

## Theme

A professional light enterprise interface with strong RECAFCO branding. The design prioritizes speed, clarity, status visibility, and low training effort for factory, maintenance, store, office, and executive users.

## Colors

| Role | Variable | Value |
|---|---|---|
| Background | `--background` | `#f5f6f8` |
| Foreground | `--foreground` | `#111827` |
| Primary | `--primary` | `#ed1c24` |
| Charcoal | `--charcoal` | `#2b2b2b` |
| Border | `--border` | `#e5e7eb` |

Use verified tokens or established Tailwind utilities. Do not add unrelated color systems without updating this file.

## Typography

Current stack:

```css
Arial, Helvetica, sans-serif
```

No external web font is active.

## Styling

- Tailwind CSS v4
- `@import "tailwindcss"`
- No `tailwind.config.ts`
- No shadcn/ui
- No Radix UI
- Custom shared components

## Border Radius

No global radius token. Current forms use restrained enterprise styling such as `rounded-md` and `0.375rem` inputs.

## Focus and Accessibility

Focus ring uses 2px RECAFCO red with 2px offset.

Requirements:

- Visible keyboard focus
- Semantic labels
- Connected validation errors
- Clear loading and disabled states
- Explicit permission-denied states
- Helpful empty states

## Mobile

Breakpoint: 640px.

At mobile sizes:

- Form text is at least 16px.
- Interactive controls are at least 44px high.
- Navigation switches to mobile mode.
- Forms become primarily single-column.
- Tables scroll or use responsive alternatives.
- Primary actions remain reachable.

## Reduced Motion

Respect `prefers-reduced-motion`. New animations must include a reduced-motion alternative.

Current animations:

- recafco-brand-enter
- recafco-scan
- system-map-fade-up
- system-map-line
- system-map-connector-pulse
- page-loading-spin / page-loading-spin-reverse (route loading screen rings: `.page-loading-ring-outer` 2.2 s clockwise, `.page-loading-ring-middle` 4.5 s counter-clockwise; the logo never rotates)
- page-loading-bar (indeterminate 1.6 s; static centred segment under reduced motion)

## Component Library

Shared custom components include:

- ActionToast
- Button
- CostVisibilityGuard
- EmptyState
- ErrorState
- Field
- FormSection
- LoadingState
- ModuleFoundation
- PageHeader
- PageLoading
- PermissionDenied
- QrLinkCard
- RetryPanel
- StatusBadge
- SubmitButton
- SystemErrorCard

Prefer extension of shared components over page-specific duplicates.

## Layout Patterns

### App Layout

Desktop uses persistent navigation and a main content area. Mobile uses a dedicated mobile navigation pattern.

### Page Order

1. Page header
2. Summary/status strip
3. Primary actions
4. Filters/search
5. Main table/form/content
6. Supporting history/audit

### Forms

Use `FormSection`, `Field`, clear required indicators, inline validation, strong submit states, and consistent action placement.

### Tables

Use clear labels, shared status presentation, explicit empty states, responsive overflow, permission-aware cost columns, and accessible row actions.

## Attachment controls

For a record with selected or interrupted files in this tab, disable corresponding detail approval and closure controls until the employee finishes, removes or skips the files. Match uploader visibility to the destination permission, status and ownership rules.

Use `AttachmentUploadFields` for ordinary files. Single mode keeps one named form field. Wizard mode keeps indexed files, categories and descriptions mounted while steps change. Closure mode passes selected files and optional types to UploadQueue. A separate closure button remains disabled until files are uploaded or explicitly skipped. Keep Excel imports separate.

Use “Attachments (Optional)” with a short description for the current record. Show “Choose Files”, “or drag files here”, the supported format list and a plain file count. Keep Remove visible on small screens. Categories and descriptions remain available under file details. Read the effective policy from `getUploadLimitsAction` for validation without displaying capacity, file sizes or transfer mechanics. Use “Uploading...”, “File uploaded.” and “Couldn't upload this file. Try again.” with Retry on failure. Announce rejected files and keep the previously selected file visible if a replacement is rejected. Ask the user to confirm keeping it before submission. Job Card save progress covers parent details only. Show file progress from XHR events and keep the file in Uploading until the server confirms the save. Use Waiting, Uploading, Uploaded, Failed and explicit Skipped states. Retry and recovery keep the same file ID and never call parent creation.

## Authentication Layout

Desktop uses a dark branded left panel and a form panel on the right. Mobile uses a single-column layout.

## CEO UI

CEO pages must be executive-only.

Do not expose create/edit controls, technician operations, store operations, or dense operational tabs.

Use early role return:

```tsx
if (context.role?.slug === "ceo_management") {
  return <CeoView />;
}
```

## Cost Visibility

Cost values are server-gated with `canViewCosts(context)`. Do not rely on CSS or client-only hiding.

## States

Use shared loading, error, retry, empty, and permission-denied components. Never expose stack traces.

## Icons

Use `lucide-react` consistently.

## Print Views

Printed work orders and reports must show RECAFCO identity, document number, dates, approvals, readable tables, and no screen-only controls.

## Rules

1. Prefer shared components.
2. Preserve RECAFCO red as primary accent.
3. Avoid random hardcoded colors.
4. Preserve 44px mobile targets.
5. Use shared status badges.
6. Keep CEO views non-operational.
7. Gate cost values on the server.
8. Respect reduced motion.
9. Prioritize operational clarity.
10. Update this file when tokens or component conventions change.

## Job Card Time Terms

Use these labels everywhere, and keep the three figures apart:

- Job Card Duration: Work Completed minus Job Card Opened. Elapsed time; never from worker hours.
- Worker Hours: Estimated Worker Hours and Actual Worker Hours, under the heading "Workers' Working Hours". Combined time of all workers.
- Manager Approved On: shown only after approval.

A missing value reads "Time not recorded" or "Not available"; never show an assumed time.
