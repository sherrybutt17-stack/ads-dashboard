import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signStripePayload, verifyStripeSignature } from "./signature";

const SECRET = "whsec_test_secret";
const NOW = 1_764_500_000;
const BODY = JSON.stringify({ id: "evt_1", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });

/** An independent HMAC, so the test does not trust signStripePayload to check itself. */
const hmac = (body: string, secret: string, t: number) =>
  createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");

describe("verifyStripeSignature", () => {
  it("accepts a correct v1 signature and returns its timestamp", () => {
    const header = `t=${NOW},v1=${hmac(BODY, SECRET, NOW)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: true, timestamp: NOW });
  });

  it("refuses the right body signed with another secret", () => {
    const header = `t=${NOW},v1=${hmac(BODY, "whsec_other", NOW)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a body changed by a single byte", () => {
    const header = `t=${NOW},v1=${hmac(BODY, SECRET, NOW)}`;
    const tampered = BODY.replace("sub_1", "sub_2");
    expect(tampered).not.toBe(BODY);
    expect(verifyStripeSignature(tampered, header, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "signature" });
    expect(verifyStripeSignature(`${BODY} `, header, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a correct signature whose timestamp is more than 300 s away (a replay)", () => {
    const old = NOW - 301;
    const header = `t=${old},v1=${hmac(BODY, SECRET, old)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "timestamp" });

    const future = NOW + 301;
    const ahead = `t=${future},v1=${hmac(BODY, SECRET, future)}`;
    expect(verifyStripeSignature(BODY, ahead, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "timestamp" });
  });

  it("accepts one exactly at the 300 s edge", () => {
    const edge = NOW - 300;
    const header = `t=${edge},v1=${hmac(BODY, SECRET, edge)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: true, timestamp: edge });
  });

  it("never lets the tolerance be 0: a 0 or negative tolerance falls back to 300 s", () => {
    const t = NOW - 100;
    const header = `t=${t},v1=${hmac(BODY, SECRET, t)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW, toleranceSec: 0 })).toEqual({ ok: true, timestamp: t });
    const stale = NOW - 1000;
    const old = `t=${stale},v1=${hmac(BODY, SECRET, stale)}`;
    expect(verifyStripeSignature(BODY, old, SECRET, { nowSec: NOW, toleranceSec: 0 })).toEqual({ ok: false, reason: "timestamp" });
    expect(verifyStripeSignature(BODY, old, SECRET, { nowSec: NOW, toleranceSec: -5 })).toEqual({ ok: false, reason: "timestamp" });
  });

  it("honours a tighter tolerance", () => {
    const t = NOW - 100;
    const header = `t=${t},v1=${hmac(BODY, SECRET, t)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW, toleranceSec: 60 })).toEqual({ ok: false, reason: "timestamp" });
  });

  it("tries every v1: during a secret roll the second one may be the valid one", () => {
    const header = `t=${NOW},v1=${hmac(BODY, "whsec_old", NOW)},v1=${hmac(BODY, SECRET, NOW)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: true, timestamp: NOW });
  });

  it("refuses a header with only a v0 signature, even a correct-looking one", () => {
    const header = `t=${NOW},v0=${hmac(BODY, SECRET, NOW)}`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "signature" });
  });

  it("ignores unknown entries and spaces", () => {
    const header = ` t=${NOW} , foo=bar, v0=deadbeef, v1=${hmac(BODY, SECRET, NOW).toUpperCase()} ,scheme=x`;
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW })).toEqual({ ok: true, timestamp: NOW });
  });

  it("calls a missing header missing", () => {
    expect(verifyStripeSignature(BODY, null, SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "missing" });
    expect(verifyStripeSignature(BODY, "", SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "missing" });
    expect(verifyStripeSignature(BODY, "   ", SECRET, { nowSec: NOW })).toEqual({ ok: false, reason: "missing" });
  });

  it("calls a header without a usable timestamp malformed", () => {
    const sig = hmac(BODY, SECRET, NOW);
    for (const header of ["garbage", `v1=${sig}`, `t=abc,v1=${sig}`, `t=${NOW}.5,v1=${sig}`, `t=${NOW},t=${NOW + 1},v1=${sig}`, "t=,v1=x"]) {
      expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW }), header).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("never accepts an empty secret, whatever the header says", () => {
    const header = `t=${NOW},v1=${hmac(BODY, "", NOW)}`;
    expect(verifyStripeSignature(BODY, header, "", { nowSec: NOW })).toEqual({ ok: false, reason: "signature" });
  });

  it("uses the real clock when no time is given", () => {
    const t = Math.floor(Date.now() / 1000);
    expect(verifyStripeSignature(BODY, signStripePayload(BODY, SECRET, t), SECRET)).toEqual({ ok: true, timestamp: t });
  });
});

describe("signStripePayload", () => {
  it("makes the header Stripe would send, and it round-trips", () => {
    const header = signStripePayload(BODY, SECRET, NOW);
    expect(header).toBe(`t=${NOW},v1=${hmac(BODY, SECRET, NOW)}`);
    expect(verifyStripeSignature(BODY, header, SECRET, { nowSec: NOW + 10 })).toEqual({ ok: true, timestamp: NOW });
  });

  it("signs unicode bodies byte-for-byte", () => {
    const body = JSON.stringify({ name: "Café Ünïcode ✓" });
    expect(verifyStripeSignature(body, signStripePayload(body, SECRET, NOW), SECRET, { nowSec: NOW })).toEqual({
      ok: true,
      timestamp: NOW,
    });
  });
});
