// Edit Job Card sections (tabs). Plain constants, importable by both the
// server page (which reads ?tab=) and the client form — a "use client"
// module's exports are only client references on the server.
export const EDIT_TABS = ["details", "dates", "team", "materials", "attachments", "additional"] as const;
export type EditTab = (typeof EDIT_TABS)[number];

export function editTabFrom(value: string | undefined | null): EditTab {
  return (EDIT_TABS as readonly string[]).includes(value ?? "") ? (value as EditTab) : "details";
}
