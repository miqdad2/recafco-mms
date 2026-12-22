// Work-time action buttons (Job Card Work Time Tracking, Sessions, Closure
// Review, Worker Activity). One meaning per colour, always with text and an
// icon, 44 px tall, 14 px bold text, visible focus ring:
//   blue  — view or edit time (View Sessions, Edit Hours, Correct Time)
//   green — save (Save Changes, Save Correction, Save Manual Time)
//   red   — cancel a recorded session (outline to open the confirmation,
//           solid to confirm)
//   grey  — dismiss (Cancel, Back, Close)
// Status badges stay small pills (StatusBadge), so they never look clickable.
// White text on #1D4ED8 / #15803D / #B91C1C all pass WCAG AA (≥ 4.5:1).

const base =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md px-4 text-sm font-bold leading-tight transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

export const timeEditButton = `${base} bg-[#1D4ED8] text-white hover:bg-[#1E40AF] focus-visible:outline-[#1D4ED8]`;
export const timeSaveButton = `${base} bg-[#15803D] text-white hover:bg-[#166534] focus-visible:outline-[#15803D]`;
export const timeDangerButton = `${base} border-2 border-[#DC2626] bg-white text-[#B91C1C] hover:bg-red-50 focus-visible:outline-[#DC2626]`;
export const timeDangerConfirmButton = `${base} bg-[#B91C1C] text-white hover:bg-[#991B1B] focus-visible:outline-[#B91C1C]`;
export const timeDismissButton = `${base} border border-[#D1D5DB] bg-white text-[#374151] hover:bg-gray-100 focus-visible:outline-[#6B7280]`;
export const timeIcon = "h-4 w-4 shrink-0";
