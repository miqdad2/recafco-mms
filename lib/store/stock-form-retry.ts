import { unstable_isUnrecognizedActionError, unstable_rethrow } from "next/navigation";

/** Client side of saved-once.ts: the answer to a stock form whose reply never arrived. */
export function lostStockReply(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  return {
    ok: false,
    error: unstable_isUnrecognizedActionError(error)
      ? "MMS was updated. Refresh this page and check Stock Movements before entering it again."
      : "The connection was lost. Send the same details again from this page: they will not be saved twice.",
  };
}
