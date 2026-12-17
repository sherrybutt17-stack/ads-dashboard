import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { signMetaState, verifyMetaState } from "./oauth-state";

const SECRET = "test-app-secret";
const CLIENT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

describe("Facebook sign-in state", () => {
  it("round-trips the client and the flow", () => {
    const connect = signMetaState(CLIENT, "connect", SECRET);
    const renew = signMetaState(CLIENT, "renew", SECRET);
    expect(verifyMetaState(connect, connect, SECRET)).toEqual({ clientId: CLIENT, flow: "connect" });
    expect(verifyMetaState(renew, renew, SECRET)).toEqual({ clientId: CLIENT, flow: "renew" });
  });

  it("still accepts a connect state signed the way it was before renewals existed", () => {
    // A sign-in in flight across the deploy must still complete.
    const nonce = "a".repeat(32);
    const payload = `${CLIENT}.${nonce}`;
    const sig = createHmac("sha256", SECRET).update(payload).digest("hex").slice(0, 32);
    const old = `${payload}.${sig}`;
    expect(verifyMetaState(old, old, SECRET)).toEqual({ clientId: CLIENT, flow: "connect" });
  });

  it("🔴 a connect state can't be turned into a renewal, or back", () => {
    const connect = signMetaState(CLIENT, "connect", SECRET, "n".repeat(32));
    const [id, nonce, sig] = connect.split(".");
    const forgedRenew = `${id}.${nonce}.renew.${sig}`;
    expect(verifyMetaState(forgedRenew, forgedRenew, SECRET)).toBeNull();

    const renew = signMetaState(CLIENT, "renew", SECRET, "n".repeat(32));
    const p = renew.split(".");
    const forgedConnect = `${p[0]}.${p[1]}.${p[3]}`;
    expect(verifyMetaState(forgedConnect, forgedConnect, SECRET)).toBeNull();
  });

  it("🔴 refuses another client's id under the same signature", () => {
    const s = signMetaState(CLIENT, "renew", SECRET);
    const swapped = s.replace(CLIENT, OTHER);
    expect(verifyMetaState(swapped, swapped, SECRET)).toBeNull();
  });

  it("refuses a state whose cookie doesn't match, or is missing", () => {
    const s = signMetaState(CLIENT, "renew", SECRET);
    const other = signMetaState(CLIENT, "renew", SECRET);
    expect(verifyMetaState(s, other, SECRET)).toBeNull();
    expect(verifyMetaState(s, "", SECRET)).toBeNull();
    // Same length, different bytes, including a non-ASCII one that changes the byte length.
    expect(verifyMetaState(s, `${s.slice(0, -1)}é`, SECRET)).toBeNull();
  });

  it("refuses a state signed with another secret, or with no secret set", () => {
    const s = signMetaState(CLIENT, "renew", "some-other-secret");
    expect(verifyMetaState(s, s, SECRET)).toBeNull();
    const t = signMetaState(CLIENT, "connect", SECRET);
    expect(verifyMetaState(t, t, undefined)).toBeNull();
  });

  it("refuses malformed states", () => {
    for (const bad of ["", "x", "a.b", "a.b.c.d.e", `${CLIENT}.n.other.sig`, `.n.sig`]) {
      expect(verifyMetaState(bad, bad, SECRET)).toBeNull();
    }
  });
});
