// Work-time action buttons (Job Card Work Time Tracking, Daily Activity,
// Sessions, Closure Review, Worker Activity, Manager Edit Hours). One meaning
// per colour, always with text and an icon, at least 44 px tall, 14 px bold
// text that never wraps, a visible focus ring, a clear disabled state:
//   Start / Resume       solid dark green #15803D
//   Pause                solid amber #B45309
//   Finish Work          solid red #DC2626
//   View Sessions        solid blue #1D4ED8
//   Enter Time Manually  solid purple #7C3AED
//   Add / Edit Hours,    blue outline #2563EB (Manager adjustments)
//   Correct Time
//   Record Additional Work, other neutral actions: light slate
//   Return for Correction amber outline
//   Cancel Session       red outline (destructive)
//   Save Changes / Approve  solid green
//   Cancel / Back / Close   grey outline
// Status badges stay small pills (StatusBadge), so they never look clickable.
// White text: green #15803D 5.0:1, amber #B45309 5.0:1, red #DC2626 4.8:1,
// blue #1D4ED8 6.7:1, purple #7C3AED 5.7:1; blue #2563EB text on white
// 5.2:1 — all WCAG AA at 14 px bold.

const base =
  "inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md px-4 text-sm font-bold leading-tight transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50 disabled:saturate-50";

export const timeStartButton = `${base} bg-[#15803D] text-white hover:bg-[#166534] focus-visible:outline-[#15803D]`;
export const timePauseButton = `${base} bg-[#B45309] text-white hover:bg-[#92400E] focus-visible:outline-[#B45309]`;
export const timeFinishButton = `${base} bg-[#DC2626] text-white hover:bg-[#B91C1C] focus-visible:outline-[#DC2626]`;
export const timeManualButton = `${base} bg-[#7C3AED] text-white hover:bg-[#6D28D9] focus-visible:outline-[#7C3AED]`;
export const timeNeutralButton = `${base} border border-[#CBD5E1] bg-[#F1F5F9] text-[#334155] hover:bg-[#E2E8F0] focus-visible:outline-[#475569]`;
export const timeEditButton = `${base} border-2 border-[#2563EB] bg-white text-[#2563EB] hover:bg-blue-50 focus-visible:outline-[#2563EB]`;
export const timeViewButton = `${base} bg-[#1D4ED8] text-white hover:bg-[#1E40AF] focus-visible:outline-[#1D4ED8]`;
// Review Hours (Manager): solid blue, as View Sessions.
export const timeReviewButton = `${base} bg-[#1D4ED8] text-white hover:bg-[#1E40AF] focus-visible:outline-[#1D4ED8]`;
export const timeReturnButton = `${base} border border-[#D97706] bg-white text-[#B45309] hover:bg-amber-50 focus-visible:outline-[#D97706]`;
export const timeSaveButton = `${base} bg-[#15803D] text-white hover:bg-[#166534] focus-visible:outline-[#15803D]`;
export const timeDangerButton = `${base} border-2 border-[#DC2626] bg-white text-[#B91C1C] hover:bg-red-50 focus-visible:outline-[#DC2626]`;
export const timeDangerConfirmButton = `${base} bg-[#B91C1C] text-white hover:bg-[#991B1B] focus-visible:outline-[#B91C1C]`;
export const timeDismissButton = `${base} border border-[#D1D5DB] bg-white text-[#374151] hover:bg-gray-100 focus-visible:outline-[#6B7280]`;
export const timeIcon = "h-4 w-4 shrink-0";
