// Result returned by the Admin → Users Edit Profile action (client-safe type).

export type EditIdentityState =
  | { status: "idle" }
  | { status: "saved"; savedAt: number }
  | { status: "error"; message: string; field?: "full_name" | "email" | "employee_number" };
