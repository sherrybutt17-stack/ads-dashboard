import Link from "next/link";
import { VerispendWordmark } from "@/components/VerispendLogo";

/**
 * The frame every signed-out page sits in: login, signup, forgot, reset, verify.
 *
 * The Verispend design's sign-in: a recessed brand panel on the left (the
 * logo, the eyebrow, the headline and the spend-to-won legend) and the form on
 * the right. The panel hides below `lg`, where the form is the whole screen
 * and the wordmark sits above it instead.
 *
 * Every colour is a token, so the panel follows the theme like the rest of the
 * app; the one decoration is a soft accent glow in its top corner, as drawn.
 */
const LEGEND: Array<[string, string]> = [
  ["Spend", "--logo-1"],
  ["Leads", "--logo-2"],
  ["Booked", "--logo-3"],
  ["Won", "--logo-4"],
];

export function AuthShell({
  children,
  pitch,
}: {
  children: React.ReactNode;
  /** A page's own headline for the brand panel. Defaults to the product's. */
  pitch?: string;
}) {
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <div
        className="grid flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
        style={{ background: "var(--surface-page)" }}
      >
        <aside
          className="relative hidden flex-col justify-between gap-10 overflow-hidden border-r px-14 py-12 lg:flex"
          style={{ background: "var(--surface-deep)", borderColor: "var(--border)" }}
          aria-label="Verispend"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                "radial-gradient(ellipse 620px 520px at 100% 0%, color-mix(in srgb, var(--violet-500) 18%, transparent), transparent 70%)",
            }}
          />
          <div className="relative">
            <VerispendWordmark size="lg" byline />
          </div>
          <div className="relative flex flex-col gap-4">
            <p
              className="font-data text-[12px] tracking-[0.2em] uppercase"
              style={{ color: "var(--violet-600)" }}
            >
              True numbers, from click to close
            </p>
            {pitch ? (
              <p
                className="max-w-[18ch] text-[40px] leading-[1.12] font-extrabold tracking-[-0.03em]"
                style={{ color: "var(--text-primary)" }}
              >
                {pitch}
              </p>
            ) : (
              <p
                className="max-w-[16ch] text-[48px] leading-[52px] font-extrabold tracking-[-0.035em]"
                style={{ color: "var(--text-primary)" }}
              >
                Every ad dollar, traced to a{" "}
                <span style={{ color: "var(--violet-600)" }}>booked</span>{" "}
                <span style={{ color: "var(--status-good)" }}>appointment.</span>
              </p>
            )}
          </div>
          <div className="relative flex flex-col gap-5">
            <ul
              className="font-data flex flex-wrap gap-x-5 gap-y-2 text-[12px] tracking-[0.16em] uppercase"
              style={{ color: "var(--text-secondary)" }}
            >
              {LEGEND.map(([label, token]) => (
                <li key={label} className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-[7px] w-[7px] rounded-full"
                    style={{ background: `var(${token})` }}
                  />
                  {label}
                </li>
              ))}
            </ul>
            <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              <Link href="/about" className="hover:underline">
                About
              </Link>
              {" · "}
              <Link href="/legal/privacy" className="hover:underline">
                Privacy
              </Link>
              {" · "}
              <Link href="/legal/terms" className="hover:underline">
                Terms
              </Link>
            </p>
          </div>
        </aside>
        <main className="flex flex-col justify-center px-4 py-12 sm:px-10 lg:px-14">
          <div className="mx-auto w-full max-w-[400px]">
            {/* The lock-up the panel carries at `lg`, for narrow screens. */}
            <div className="mb-7 lg:hidden">
              <VerispendWordmark />
            </div>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

/** The heading pair every auth page opens with, so the type ramp stays put. */
export function AuthHeading({
  title,
  children,
}: {
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <>
      <h1
        className="text-[28px] leading-[34px] font-bold tracking-[-0.02em]"
        style={{ color: "var(--text-primary)" }}
      >
        {title}
      </h1>
      {children && (
        <p
          className="mt-2 text-[13px] leading-relaxed"
          style={{ color: "var(--text-secondary)" }}
        >
          {children}
        </p>
      )}
    </>
  );
}

/** A labelled input, as the design's sign-in draws it: a plain label over a 44px field. */
export function AuthField({
  label,
  hint,
  ...input
}: { label: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="mt-4 block">
      <span className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
        {label}
      </span>
      <input {...input} className="field mt-1.5 min-h-[44px] text-[15px]" />
      {hint && (
        <span
          className="mt-1.5 block text-[11px]"
          style={{ color: "var(--text-muted)" }}
        >
          {hint}
        </span>
      )}
    </label>
  );
}

/** The inline form error. Red type on the page, not a badge — it isn't a status. */
export function AuthError({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="alert"
      className="mt-3 text-[12px] leading-relaxed"
      style={{ color: "var(--status-critical)" }}
    >
      {children}
    </p>
  );
}
