"use client";

import { useState, type ReactNode } from "react";

/**
 * Notice or form for "Request Materials for This Job". The notice is only for
 * someone who arrives while a request is already open. Saving the form creates
 * an open request and refreshes this page: the form must stay on screen then,
 * because its files are uploaded after the save and leaving it cancels them.
 */
export function OpenRequestGate({ hasOpenRequest, notice, children }: { hasOpenRequest: boolean; notice: ReactNode; children: ReactNode }) {
  const [formShown, setFormShown] = useState(!hasOpenRequest);
  if (!hasOpenRequest && !formShown) setFormShown(true);
  return hasOpenRequest && !formShown ? notice : children;
}
