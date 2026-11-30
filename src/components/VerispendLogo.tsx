import { PRODUCT_NAME } from "@/lib/brand";

/**
 * The Verispend mark: the approved ledger funnel.
 *
 * Four rounded lines narrowing to a dot, blue to green: spend, leads, booked,
 * and the closed sale. The colours are the `--logo-*` tokens, so the mark
 * follows the theme (brighter on dark, deeper on light) and never takes a
 * client's accent. Geometry is the design's, unchanged.
 *
 * Decorative wherever it sits beside the product name, which is why it is
 * `aria-hidden`; on its own, pass `label` and it becomes an image.
 */
export function VerispendMark({ size = 22, label }: { size?: number; label?: string }) {
  return (
    <svg
      width={size}
      height={Math.round(size * (43 / 40))}
      viewBox="12 12 40 43"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      className="shrink-0"
    >
      <rect x="12" y="12" width="40" height="7" rx="3.5" fill="var(--logo-1)" />
      <rect x="18" y="24" width="28" height="7" rx="3.5" fill="var(--logo-2)" />
      <rect x="24" y="36" width="16" height="7" rx="3.5" fill="var(--logo-3)" />
      <rect x="28.5" y="48" width="7" height="7" rx="3.5" fill="var(--logo-4)" />
    </svg>
  );
}

/** The mark with the product's name beside it, as the design's sidebar and sign-in pages show it. */
export function VerispendWordmark({
  size = "md",
  byline = false,
}: {
  size?: "md" | "lg";
  /** "by Growth Guild", the company behind the product, as on the sign-in page. */
  byline?: boolean;
}) {
  const lg = size === "lg";
  return (
    <span className="inline-flex items-center gap-2.5">
      <VerispendMark size={lg ? 24 : 20} />
      <span
        className={lg ? "text-[22px] font-bold" : "text-[18px] font-bold"}
        style={{ color: "var(--text-primary)", letterSpacing: "-0.02em" }}
      >
        {PRODUCT_NAME}
      </span>
      {byline && (
        <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
          by Growth Guild
        </span>
      )}
    </span>
  );
}
