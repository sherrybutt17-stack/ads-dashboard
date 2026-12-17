import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { signMetaState } from "@/lib/meta/oauth-state";

/**
 * The Facebook callback, both flows, at the route level.
 *
 * The renewal writes to every client of an agency, so the things worth proving
 * here are who it runs for and when it must not run at all: only on a state the
 * authorize route signed FOR a renewal, only for the agency of the client that
 * state names, and never on a tampered or replayed state.
 */

const SECRET = "test-meta-app-secret";
const CLIENT = "11111111-1111-1111-1111-111111111111";
const AGENCY = "aaaaaaaa-0000-4000-8000-00000000000a";

let session: { role: string } | null = { role: "agency" };
const calls = {
  exchange: [] as string[],
  renew: [] as Array<[string, string, Date | null]>,
  stash: [] as string[],
  audit: [] as Array<{ action: string; metadata?: unknown }>,
};
let renewResult = { total: 44, renewed: 40, alreadyLonger: 1, unreachable: [{ adAccountId: "999" }] };
let renewError: Error | null = null;
const NEW_END = new Date("2027-02-15T12:00:00Z");

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({
  getSessionUser: async () => session,
  isAgencyOperator: (s: { role: string } | null) => s?.role === "agency",
}));
vi.mock("@/lib/clients", () => ({
  getClientUnscoped: async (id: string) =>
    id === CLIENT ? { id: CLIENT, slug: "alpha-clinic", agencyId: AGENCY } : null,
}));
vi.mock("@/lib/audit", () => ({
  record: async (e: { action: string; metadata?: unknown }) => {
    calls.audit.push(e);
  },
  requestContext: () => ({}),
}));
vi.mock("@/lib/meta/oauth", () => ({
  exchangeMetaCode: async (code: string) => {
    calls.exchange.push(code);
    return { accessToken: "fresh-user-token", expiresAt: NEW_END };
  },
}));
vi.mock("@/lib/meta/connect", () => ({
  stashMetaConnection: async (clientId: string) => {
    calls.stash.push(clientId);
    return "stash-123456";
  },
}));
vi.mock("@/lib/meta/renew", () => ({
  renewAgencyMetaSignins: async (agencyId: string, token: string, expiresAt: Date | null) => {
    calls.renew.push([agencyId, token, expiresAt]);
    if (renewError) throw renewError;
    return renewResult;
  },
}));
// The authorize route is imported only for its cookie name.
vi.mock("../authorize/route", () => ({ META_STATE_COOKIE: "meta_oauth_state" }));

const savedSecret = process.env.META_APP_SECRET;
process.env.META_APP_SECRET = SECRET;
const { GET } = await import("./route");

afterAll(() => {
  if (savedSecret === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = savedSecret;
});

function callback(state: string, cookie: string | null, code = "the-code") {
  const url = `https://dash.example.com/api/oauth/meta/callback?code=${code}&state=${encodeURIComponent(state)}`;
  return new NextRequest(url, cookie === null ? {} : { headers: { cookie: `meta_oauth_state=${cookie}` } });
}

beforeEach(() => {
  session = { role: "agency" };
  calls.exchange.length = 0;
  calls.renew.length = 0;
  calls.stash.length = 0;
  calls.audit.length = 0;
  renewResult = { total: 44, renewed: 40, alreadyLonger: 1, unreachable: [{ adAccountId: "999" }] };
  renewError = null;
});

describe("the Facebook callback: Renew all", () => {
  it("renews the agency of the client the state names, and returns with the counts", async () => {
    const state = signMetaState(CLIENT, "renew", SECRET);
    const res = await GET(callback(state, state));

    expect(calls.renew).toEqual([[AGENCY, "fresh-user-token", NEW_END]]);
    expect(calls.stash).toEqual([]); // a renewal attaches nothing
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe("/c/alpha-clinic/setup");
    // Renewed plus already-longer: every reachable one is now fresh.
    expect(to.searchParams.get("metaRenewed")).toBe("41");
    expect(to.searchParams.get("metaRenewTotal")).toBe("44");
    expect(to.hash).toBe("#meta");
    expect(res.headers.get("set-cookie")).toMatch(/meta_oauth_state=;/);

    const audit = calls.audit.find((a) => a.action === "meta.signins_renewed");
    expect(audit?.metadata).toEqual({
      total: 44,
      renewed: 40,
      alreadyLonger: 1,
      unreachable: ["999"],
      tokenExpiresAt: NEW_END.toISOString(),
    });
    expect(JSON.stringify(calls.audit)).not.toContain("fresh-user-token");
  });

  it("🔴 a connect state never renews", async () => {
    const state = signMetaState(CLIENT, "connect", SECRET);
    const res = await GET(callback(state, state));
    expect(calls.renew).toEqual([]);
    expect(calls.stash).toEqual([CLIENT]);
    expect(new URL(res.headers.get("location")!).searchParams.get("metaStash")).toBe("stash-123456");
  });

  it("🔴 a forged renew state, or one without its cookie, does nothing at all", async () => {
    const connect = signMetaState(CLIENT, "connect", SECRET, "n".repeat(32));
    const [id, nonce, sig] = connect.split(".");
    const forged = `${id}.${nonce}.renew.${sig}`;
    for (const [state, cookie] of [
      [forged, forged],
      [signMetaState(CLIENT, "renew", SECRET), null],
      [signMetaState(CLIENT, "renew", "another-secret"), null],
    ] as const) {
      const s = state;
      const res = await GET(callback(s, cookie === null ? null : cookie));
      const to = new URL(res.headers.get("location")!);
      expect(to.pathname).toBe("/oauth/result");
      expect(to.searchParams.get("status")).toBe("error");
    }
    expect(calls.exchange).toEqual([]);
    expect(calls.renew).toEqual([]);
  });

  it("refuses anyone who isn't agency staff before touching Facebook", async () => {
    session = { role: "client" };
    const state = signMetaState(CLIENT, "renew", SECRET);
    const res = await GET(callback(state, state));
    expect(res.status).toBe(403);
    expect(calls.exchange).toEqual([]);
    expect(calls.renew).toEqual([]);
  });

  it("a renewal Facebook refuses lands on the error page, redacted, with nothing audited as renewed", async () => {
    // What listing the login's ad accounts throws when Facebook says no: the
    // client's MetaApiError, whose raw text never reaches a URL.
    renewError = Object.assign(new Error("Malformed access token EAAsecret123"), {
      name: "MetaApiError",
      status: 400,
      code: 190,
    });
    const state = signMetaState(CLIENT, "renew", SECRET);
    const res = await GET(callback(state, state));
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe("/oauth/result");
    expect(to.searchParams.get("status")).toBe("error");
    expect(to.toString()).not.toContain("EAAsecret123");
    expect(calls.audit.some((a) => a.action === "meta.signins_renewed")).toBe(false);
  });

  it("our own refusal reaches the page as written", async () => {
    // Plain Errors are the app's own words (see api-failure.ts), e.g. this one
    // from listing a login's ad accounts.
    renewError = new Error(
      "This Facebook account can reach more than 2,000 ad accounts; refusing to show a partial list",
    );
    const state = signMetaState(CLIENT, "renew", SECRET);
    const res = await GET(callback(state, state));
    expect(new URL(res.headers.get("location")!).searchParams.get("message")).toMatch(/more than 2,000 ad accounts/);
  });

  it("a client that no longer exists renews nothing", async () => {
    const state = signMetaState("22222222-2222-2222-2222-222222222222", "renew", SECRET);
    const res = await GET(callback(state, state));
    expect(new URL(res.headers.get("location")!).pathname).toBe("/oauth/result");
    expect(calls.renew).toEqual([]);
  });
});
