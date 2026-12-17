import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The signed `state` carried through Facebook's consent screen.
 *
 * It binds the sign-in to the client the flow started from — HMAC-signed with
 * the app secret, so a tampered client id cannot attach someone's ad accounts
 * to another tenant — and it says which of the two flows this is:
 *
 *   - `connect`: "Continue with Facebook" on one client. The token is stashed
 *     and the operator picks which ad accounts belong to the client.
 *   - `renew`: "Renew all Facebook sign-ins". The token replaces the expiring
 *     sign-in on every ad account of the client's agency that it can reach.
 *
 * 🔴 The flow is INSIDE the signed payload. A renewal writes to every client
 * of an agency, so a connect state must not be turnable into a renew state (or
 * back) by editing the URL: either edit changes the payload, and the signature
 * no longer matches.
 *
 * The state is also echoed in a short-lived cookie by the authorize route, and
 * must match it exactly: the signature stops a tampered state, the cookie stops
 * someone else's completed consent being replayed into this browser.
 *
 * Shapes: `clientId.nonce.sig` for connect — unchanged from before renewals
 * existed, so a sign-in in flight across a deploy still completes — and
 * `clientId.nonce.renew.sig` for renew.
 */

export type MetaFlow = "connect" | "renew";

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex").slice(0, 32);
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function signMetaState(
  clientId: string,
  flow: MetaFlow,
  secret: string,
  nonce: string = randomBytes(16).toString("hex"),
): string {
  const payload = flow === "renew" ? `${clientId}.${nonce}.renew` : `${clientId}.${nonce}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** The client and flow a state was signed for, or null if it fails any check. */
export function verifyMetaState(
  state: string,
  cookie: string,
  secret: string | undefined,
): { clientId: string; flow: MetaFlow } | null {
  if (!secret || !state || !cookie) return null;
  if (!sameText(state, cookie)) return null;

  const parts = state.split(".");
  let flow: MetaFlow;
  if (parts.length === 3) flow = "connect";
  else if (parts.length === 4 && parts[2] === "renew") flow = "renew";
  else return null;

  const sig = parts[parts.length - 1];
  const payload = parts.slice(0, -1).join(".");
  if (!sameText(sig, sign(payload, secret))) return null;

  const clientId = parts[0];
  return clientId ? { clientId, flow } : null;
}
