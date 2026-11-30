/**
 * Stripe webhook signatures, checked by hand rather than with the `stripe`
 * package (the app talks to Stripe with plain `fetch`, see `@/lib/stripe/client`).
 *
 * Stripe sends `Stripe-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>][,v0=…]`.
 * Each `v1` is HMAC-SHA256 over `${t}.${rawBody}` keyed with the endpoint's
 * `whsec_…` secret. While a secret is being rolled Stripe signs with both the old
 * and the new one, so EVERY `v1` is tried. `v0` (and any unknown entry) is
 * ignored: only `v1` is accepted.
 *
 * The timestamp must be within 5 minutes of now, so a captured delivery cannot
 * be replayed later. The tolerance is never 0: a 0 would switch the check off
 * in Stripe's own libraries, so 0 or less falls back to the 300 s default.
 *
 * No database and no "server-only": the fake Stripe signs with this too.
 */
import { createHmac } from "node:crypto";
import { safeEqual } from "@/lib/crypto";

export type SignatureCheck =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "timestamp" | "signature" };

const DEFAULT_TOLERANCE_SEC = 300;

function hmacHex(rawBody: string, secret: string, timestampSec: number): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`, "utf8").digest("hex");
}

/**
 * Stripe-Signature: t=…,v1=…[,v1=…][,v0=…]… — unknown entries ignored, only v1 used.
 * HMAC-SHA256(secret, `${t}.${rawBody}`) hex, compared with safeEqual (src/lib/crypto.ts)
 * against EVERY v1. Tolerance 300 s (never 0).
 *
 *   missing    no header at all
 *   malformed  no usable `t=` (absent, repeated with different values, or not whole seconds)
 *   signature  no `v1` matches (including a header with no `v1` at all, e.g. v0 only)
 *   timestamp  a `v1` matches but `t` is more than the tolerance away from now
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  opts: { nowSec?: number; toleranceSec?: number } = {},
): SignatureCheck {
  if (header === null || header.trim() === "") return { ok: false, reason: "missing" };

  let timestamp: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      if (!/^\d{1,12}$/.test(value)) return { ok: false, reason: "malformed" };
      const t = Number(value);
      if (timestamp !== null && timestamp !== t) return { ok: false, reason: "malformed" };
      timestamp = t;
    } else if (key === "v1" && value) {
      v1.push(value.toLowerCase());
    }
  }
  if (timestamp === null) return { ok: false, reason: "malformed" };
  // An empty secret would make the HMAC forgeable by anyone; never accept it.
  if (!secret || v1.length === 0) return { ok: false, reason: "signature" };

  const expected = hmacHex(rawBody, secret, timestamp);
  // `some` stops early, but each comparison is constant-time, and how many
  // entries the sender chose to send is not a secret.
  if (!v1.some((candidate) => safeEqual(candidate, expected))) return { ok: false, reason: "signature" };

  const tolerance =
    typeof opts.toleranceSec === "number" && Number.isFinite(opts.toleranceSec) && opts.toleranceSec > 0
      ? opts.toleranceSec
      : DEFAULT_TOLERANCE_SEC;
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) return { ok: false, reason: "timestamp" };

  return { ok: true, timestamp };
}

/** "t=<ts>,v1=<hex>" — for tests and the fake Stripe only. */
export function signStripePayload(rawBody: string, secret: string, timestampSec: number): string {
  return `t=${timestampSec},v1=${hmacHex(rawBody, secret, timestampSec)}`;
}
