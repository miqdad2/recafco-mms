import { Boxes, HardHat, LockKeyhole, Wrench } from "lucide-react";
import { connection } from "next/server";

import { AnniversaryEmblem } from "@/components/auth/anniversary-emblem";
import { AuthLogo } from "@/components/auth/auth-logo";
import { getAnniversaryYears } from "@/lib/brand/company-anniversary";

// Informational only — these are not links on a pre-login screen.
const highlights = [
  { icon: Wrench, title: "Job Cards", subtitle: "& Work Orders" },
  { icon: Boxes, title: "Materials", subtitle: "& Inventory" },
  { icon: HardHat, title: "Workers", subtitle: "& Maintenance" }
];

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  // Render per request so the anniversary is never frozen at the build year;
  // the client emblem then follows the browser clock across Kuwait New Year.
  await connection();
  const anniversaryYears = getAnniversaryYears();

  return (
    <main className="min-h-screen bg-[#F4F7FB]">
      {/* Login Redesign: ~60/40 split on desktop. The right column keeps a
          500px floor so the 480px card never gets squeezed at exactly the
          lg breakpoint; above ~1250px the 3:2 ratio takes over. */}
      <div className="grid min-h-screen lg:grid-cols-[minmax(0,1.5fr)_minmax(500px,1fr)]">
        <section className="relative hidden overflow-hidden bg-[#0B1424] text-white lg:block">
          {/* The real RECAFCO factory photo. Positioned well right of centre so
              the lit hall and the RECAFCO sign stay in frame when the
              4:3 photo is cropped to a taller panel. */}
          <div
            className="absolute inset-0 bg-cover bg-no-repeat bg-[position:82%_center]"
            style={{ backgroundImage: "url('/bg_img.jpg')" }}
            aria-hidden="true"
          />
          {/* Navy overlay: heavy on the left where the text sits, light on
              the right so the lit building reads through, plus a bottom
              fade that keeps the footer legible over the wet floor. */}
          <div
            className="absolute inset-0 bg-gradient-to-r from-[#081226]/85 via-[#0B1730]/40 to-transparent"
            aria-hidden="true"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#060D1C]/80 via-transparent to-[#060D1C]/25" aria-hidden="true" />

          <div className="relative flex min-h-screen flex-col px-12 pb-8 pt-12 xl:px-16 2xl:px-20 2xl:pt-16 [@media(max-height:820px)]:pb-5 [@media(max-height:820px)]:pt-8">
            {/* White logo tile inside a thin glass frame, as in the approved design. */}
            <div className="w-fit rounded-[20px] border border-white/20 bg-white/10 p-2 shadow-[0_16px_40px_-14px_rgba(0,0,0,0.7)] backdrop-blur-sm">
              <div className="rounded-[14px] bg-white px-3 py-2">
                <AuthLogo className="w-[118px] 2xl:w-[140px]" priority />
              </div>
            </div>

            <div className="flex flex-1 flex-col justify-center py-10 [@media(max-height:820px)]:py-6">
              <div className="max-w-[560px]">
                <p className="inline-flex items-center gap-2.5 rounded-full border border-white/20 bg-white/10 px-3.5 py-1.5 text-[13px] font-semibold uppercase tracking-[0.06em] text-white backdrop-blur-sm">
                  <span className="size-1.5 rounded-full bg-[#ED1C24] shadow-[0_0_8px_2px_rgba(237,28,36,0.65)]" aria-hidden="true" />
                  RECAFCO internal system
                </p>
                <p
                  className="mt-5 text-[44px] font-black leading-[1.04] tracking-[-0.02em] xl:text-5xl 2xl:text-[56px]"
                  style={{ textShadow: "0 2px 18px rgba(0,0,0,0.45)" }}
                >
                  Maintenance
                  <br />
                  Management
                  <br />
                  <span className="text-[#ED1C24]">System</span>
                </p>
                <p
                  className="mt-6 max-w-[440px] [@media(max-height:820px)]:mt-4 text-[17px] leading-7 text-[#D7DEEA]"
                  style={{ textShadow: "0 1px 8px rgba(0,0,0,0.45)" }}
                >
                  Secure enterprise access for RECAFCO maintenance operations, job cards, materials, and work management.
                </p>
              </div>

              <ul className="mt-10 [@media(max-height:820px)]:mt-7 grid w-full max-w-[460px] grid-cols-3 gap-4" aria-label="System areas">
                {highlights.map(({ icon: Icon, title, subtitle }) => (
                  <li
                    key={title}
                    className="flex flex-col items-center rounded-[14px] border border-white/20 bg-white/[0.08] px-3 py-5 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_12px_30px_-16px_rgba(0,0,0,0.7)] backdrop-blur-md"
                  >
                    <Icon className="h-8 w-8 text-[#ED1C24]" strokeWidth={1.6} aria-hidden="true" />
                    <span className="mt-3 text-sm font-medium leading-5 text-white">{title}</span>
                    <span className="text-sm font-medium leading-5 text-white">{subtitle}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex items-center gap-5 border-t border-white/15 pt-6 [@media(max-height:820px)]:pt-4 text-xs font-medium uppercase tracking-[0.12em] text-[#C3CBD8]">
              {/* Below xl the panel is too narrow for all three; the pill above already says it. */}
              <span className="hidden shrink-0 xl:inline">RECAFCO internal system</span>
              <span className="hidden h-7 w-px shrink-0 bg-white/25 xl:block" aria-hidden="true" />
              <AnniversaryEmblem initialYears={anniversaryYears} />
              <span className="ml-auto flex shrink-0 items-center gap-2">
                Secure access only
                <LockKeyhole className="h-4 w-4" aria-hidden="true" />
              </span>
            </div>
          </div>
        </section>

        <section className="flex min-h-screen flex-col bg-[linear-gradient(160deg,#F7F9FC_0%,#EEF2F7_100%)]">
          {/* Below lg the photo panel is hidden; tablets get a slim
              branded photo strip so the page still reads as RECAFCO, while
              phones go straight to the form (the card carries the logo). */}
          <div className="relative hidden h-36 overflow-hidden bg-[#0B1424] md:block lg:hidden">
            <div
              className="absolute inset-0 bg-cover bg-no-repeat bg-[position:60%_62%]"
              style={{ backgroundImage: "url('/bg_img.jpg')" }}
              aria-hidden="true"
            />
            <div className="absolute inset-0 bg-gradient-to-r from-[#081226]/90 via-[#0B1730]/60 to-[#0B1730]/20" aria-hidden="true" />
            <div className="relative flex h-full items-center px-10">
              <p className="text-2xl font-black leading-tight text-white">
                Maintenance Management <span className="text-[#ED1C24]">System</span>
              </p>
            </div>
          </div>
          <div className="flex flex-1 items-start justify-center px-4 py-6 sm:items-center sm:px-8 sm:py-10 lg:[@media(max-height:820px)]:py-5">{children}</div>
        </section>
      </div>
    </main>
  );
}
