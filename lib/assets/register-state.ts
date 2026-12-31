// The Assets & Equipment register's own state (which type popup is open, and
// its search and filters) kept in the address, so it survives opening an
// asset, adding or editing one, and coming back. Client-safe; every link is
// built here from values, never from an address taken from the request.

export type RegisterState = { type: string | null; q: string; status: string; movement: string };

export const EMPTY_REGISTER_STATE: RegisterState = { type: null, q: "", status: "", movement: "" };

const KEYS = { type: "asset_type", q: "asset_q", status: "asset_status", movement: "asset_movement" } as const;

type ParamSource = { get(key: string): string | null } | Record<string, string | string[] | undefined>;

function read(source: ParamSource, key: string): string {
  const value = typeof (source as { get?: unknown }).get === "function"
    ? (source as { get(k: string): string | null }).get(key)
    : (source as Record<string, string | string[] | undefined>)[key];
  return (Array.isArray(value) ? value[0] : value)?.slice(0, 120) ?? "";
}

export function readRegisterState(source: ParamSource): RegisterState {
  return {
    type: read(source, KEYS.type) || null,
    q: read(source, KEYS.q),
    status: read(source, KEYS.status),
    movement: read(source, KEYS.movement),
  };
}

function build(path: string, state: RegisterState, extra: Record<string, string | null | undefined>): string {
  const params = new URLSearchParams();
  // Search and filters belong to an open popup; without one they mean nothing.
  if (state.type) {
    params.set(KEYS.type, state.type);
    if (state.q) params.set(KEYS.q, state.q);
    if (state.status) params.set(KEYS.status, state.status);
    if (state.movement) params.set(KEYS.movement, state.movement);
  }
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export const registerHref = (state: RegisterState, extra: Record<string, string | null | undefined> = {}) => build("/assets", state, extra);

/** An asset's own page, remembering the register it was opened from. */
export const assetPageHref = (id: string, state: RegisterState, extra: Record<string, string | null | undefined> = {}) => build(`/assets/${id}`, state, extra);
