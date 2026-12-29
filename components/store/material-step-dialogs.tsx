"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, X } from "lucide-react";

// The two short confirmations of the new-material workflow. Both are shown
// from the saved records (the page reads them again), never from the form.
//
// - Material registered: after Register Only.
// - Material request submitted: after a request started for one material.

type Step = { label: string; href: string };

function StepDialog({ title, children, next, done }: { title: string; children: ReactNode; next: Step | null; done: Step }) {
  const router = useRouter();
  const dialog = useRef<HTMLDivElement>(null);
  const close = () => router.replace(done.href, { scroll: false });

  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>("[data-first]")?.focus();
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") close();
    if (e.key !== "Tab") return;
    const stops = [...dialog.current!.querySelectorAll<HTMLElement>("a, button")];
    const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
    if (document.activeElement !== edge) return;
    e.preventDefault();
    (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
  }

  const button = "inline-flex min-h-[44px] flex-1 items-center justify-center rounded-md px-4 text-sm font-bold transition";
  const primary = "bg-[#ED1C24] text-white hover:bg-[#c8181e]";
  const plain = "border border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50";

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" aria-hidden="true" onClick={close} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="presentation">
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby="material-step-heading"
          onKeyDown={onKeyDown}
          className="flex max-h-[90dvh] w-full max-w-[440px] flex-col rounded-xl bg-white shadow-2xl"
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-[#15803D]" aria-hidden="true" />
              <h2 id="material-step-heading" className="min-w-0 flex-1 text-lg font-black text-[#111827]">{title}</h2>
              <button type="button" onClick={close} aria-label="Close" className="-mr-2 -mt-1 rounded-md p-1.5 text-[#4B5563] hover:bg-gray-100">
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <div className="mt-2 text-sm leading-relaxed text-[#111827] [overflow-wrap:anywhere]">{children}</div>
          </div>
          <div className="flex shrink-0 flex-col gap-2 px-6 pb-5 pt-4 sm:flex-row">
            {next && (
              <Link href={next.href} scroll={false} data-first className={`${button} ${primary}`}>
                {next.label}
              </Link>
            )}
            <button type="button" onClick={close} data-first={next ? undefined : true} className={`${button} ${next ? plain : primary}`}>
              {done.label}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export function MaterialRegisteredDialog({ name, balance, unit, requestHref }: { name: string; balance: string; unit: string; requestHref: string | null }) {
  return (
    <StepDialog
      title="Material registered"
      next={requestHref ? { label: "Start Material Request", href: requestHref } : null}
      done={{ label: "Done", href: "/store/offline-inventory" }}
    >
      <p className="text-base font-bold">{name}</p>
      <p className="mt-1">
        Current balance: <strong className="tabular-nums">{balance} {unit}</strong>
      </p>
    </StepDialog>
  );
}

export function MaterialRequestSubmittedDialog({
  requestNumber,
  items,
  receiveHref,
  laterHref,
}: {
  requestNumber: string;
  items: Array<{ id: string; name: string; quantity: string }>;
  // null for a viewer who may not receive stock.
  receiveHref: string | null;
  laterHref: string;
}) {
  const [only] = items;
  return (
    <StepDialog
      title="Material request submitted"
      next={receiveHref ? { label: "Receive Materials", href: receiveHref } : null}
      done={{ label: receiveHref ? "Receive Later" : "Close", href: laterHref }}
    >
      {items.length === 1 ? (
        <>
          <p>
            <strong>{requestNumber}</strong> · <strong>{only.name}</strong>
          </p>
          <p className="mt-1">
            Requested: <strong className="tabular-nums">{only.quantity}</strong>
          </p>
        </>
      ) : (
        <>
          <p>
            <strong>{requestNumber}</strong> · {items.length} materials
          </p>
          <ul className="mt-1 divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB] px-3">
            {items.map((item) => (
              <li key={item.id} className="flex justify-between gap-4 py-1.5">
                <span className="min-w-0">{item.name}</span>
                <strong className="shrink-0 tabular-nums">{item.quantity}</strong>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-3 font-semibold">
        {receiveHref ? "Has the material arrived? If yes, record the quantity received now." : "It stays under Pending Receive until the store receives it."}
      </p>
    </StepDialog>
  );
}
