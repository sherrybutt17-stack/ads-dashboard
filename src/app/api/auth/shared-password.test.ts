import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { User } from "@/db/schema";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";

/**
 * 🔴 Leak #11: the shared password used to mint an identity that did not exist.
 *
 * `userId: "shared"` has no row in `users`, and `getSessionUser` returns it
 * without a database read — that is the whole point of the special case. The
 * consequences all follow from it: nothing can demote it, deactivate it or
 * revoke its grants; it is `staff`, meaning every client in the database; it
 * lasts thirty days; and every action it takes is attributed to nobody.
 *
 * ── Why most of this file reads source rather than calling the handler ───
 *
 * The handler is a Next.js route that reaches for cookies, a database and an
 * audit sink. Standing all three up would test the mocks. What actually needs
 * pinning is the SHAPE of the decision — that the phantom is reachable only
 * behind an emptiness check, that a bound user is preferred to it, and that its
 * lifetime is not the ordinary one — and those are structural facts a source
 * read can hold honestly. `session.test.ts` covers the token itself.
 *
 * The bound account is the exception, and is also called for real below:
 * 🔴 the shared password must sign in WITHOUT an emailed code. Several people
 * use it, and a code would go to one person's inbox — everyone else locked
 * out, which is what happened when it asked for one.
 */

const read = (...p: string[]) => readFileSync(join(process.cwd(), ...p), "utf8");
/** Comments explain the old behaviour at length; assertions must not match prose. */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const SRC = read("src", "app", "api", "auth", "route.ts");
const CODE = strip(SRC);
/** The step that issues the session for a personal login's emailed code. */
const CODE_STEP = strip(read("src", "app", "api", "auth", "code", "route.ts"));
/** Where the cookie and token are written. */
const SESSION_CODE = strip(read("src", "lib", "login-session.ts"));
const TWO_STEP = strip(read("src", "lib", "two-step.ts"));
/** The bound-account branch: from the lookup to the first-run fallback. */
const BOUND = CODE.slice(
  CODE.indexOf("const bound = await bootstrapUser()"),
  CODE.indexOf("(await countActivatedOperators()) === 0"),
);

describe("shared-password bootstrap", () => {
  it("parses to something worth asserting against", () => {
    // Guards the comment-stripping: if it ate the file, every check below
    // passes or fails for the wrong reason.
    expect(CODE).toContain("export async function POST");
    expect(CODE.length).toBeGreaterThan(1000);
    expect(BOUND.length).toBeGreaterThan(50);
  });

  it("🔴 mints the identity-less session only when nobody can sign in", () => {
    /*
     * The phantom is defensible in exactly one situation: no login anyone can
     * use, where there is nothing to bind to and no way to create the first
     * account without getting in. Every occurrence must sit behind that check
     * or behind the dev-only branch.
     *
     * "A team login works", not "a row exists" — `countActivatedOperators`
     * ignores unaccepted invites, other agencies' sign-ups and clients, each of
     * which used to close this door on the team. Pinned in `users.test.ts`.
     */
    const phantom = [...CODE.matchAll(/userId: "shared"/g)];
    expect(phantom.length).toBe(2); // the dev branch, and the first-run branch

    // The production one is guarded by an emptiness check.
    expect(CODE).toMatch(/\(await countActivatedOperators\(\)\) === 0/);
    const firstRun = CODE.indexOf("(await countActivatedOperators()) === 0");
    const nextPhantom = CODE.indexOf('userId: "shared"', firstRun);
    expect(nextPhantom).toBeGreaterThan(firstRun);
    expect(nextPhantom - firstRun).toBeLessThan(200);
  });

  it("🔴 prefers a real, named account over the phantom", () => {
    // `bootstrapUser()` has to be consulted BEFORE the emptiness fallback, or
    // an operator who bound the password to a user would still get an
    // anonymous session on a database that happens to have no users.
    const bound = CODE.indexOf("await bootstrapUser()");
    const firstRun = CODE.indexOf("(await countActivatedOperators()) === 0");
    expect(bound).toBeGreaterThan(-1);
    expect(firstRun).toBeGreaterThan(bound);
  });

  it("🔴 refuses a disabled account through the side door", () => {
    // Binding the shared password to a user must not outlive disabling that
    // user — otherwise "revoke their access" silently leaves a way in.
    expect(CODE).toMatch(/status === "active"/);
  });

  it("gives the first-run session a short life of its own", () => {
    /*
     * Nothing can revoke a session with no row behind it, so its expiry is the
     * only control there is over how long it exists. Thirty days is the wrong
     * number for a door that exists to be walked through once.
     */
    expect(CODE).toContain("BOOTSTRAP_SESSION_TTL_MS");
    const ttl = /const BOOTSTRAP_SESSION_TTL_MS = ([^;]+);/.exec(CODE)?.[1] ?? "";
    // Multiplied out rather than evaluated: the declaration is written as a
    // product of plain integers, and `eval` in a test is a habit worth not
    // having even where the input is our own source.
    const ms = ttl
      .split("*")
      .map((n) => Number(n.trim().replace(/_/g, "")))
      .reduce((a, b) => a * b, 1);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    expect(CODE).toMatch(/sessionTtlMs = BOOTSTRAP_SESSION_TTL_MS/);
  });

  it("🔴 does not mint a 30-day token for it by ignoring the override", () => {
    // The TTL only matters if it reaches the token AND the cookie. Setting a
    // variable nobody passes on is the failure this catches. The cookie is
    // written by `sessionResponse` (shared with the sign-in code step), which
    // must use the TTL it is handed for both.
    expect(CODE).toMatch(/sessionResponse\(payload, sessionTtlMs\)/);
    expect(SESSION_CODE).toMatch(/createSessionToken\(payload, Date\.now\(\), ttlMs\)/);
    expect(SESSION_CODE).toMatch(/maxAge: Math\.floor\(ttlMs \/ 1000\)/);
  });

  it("tells a refused operator what to do instead", () => {
    // A dead end here is a support ticket the operator cannot raise, because
    // the thing they cannot reach is the tool they would raise it from.
    expect(SRC).toMatch(/Sign in with your email/);
    expect(SRC).toMatch(/Forgot your password/);
  });

  it("records the refusal", () => {
    // A shared password being tried after it was retired is worth seeing —
    // it is either an operator who needs telling, or somebody who should not
    // have it.
    expect(CODE).toMatch(/auth\.shared_refused/);
  });

  it("🔴 does not un-pend an invite the shared password is bound to", () => {
    /*
     * A bound login that has not accepted its invite must keep looking like
     * one, or its leaked link can no longer be killed by "New invite link".
     */
    expect(BOUND).toMatch(/if \(bound\.emailVerifiedAt\) await touchLastLogin\(bound\.id\)/);
    expect(BOUND).not.toMatch(/^\s*await touchLastLogin\(bound\.id\)/m);
    // The code step keeps the same rule, as a backstop.
    expect(CODE_STEP).toMatch(/if \(user\.emailVerifiedAt\) await touchLastLogin\(user\.id\)/);
    expect(CODE_STEP).not.toMatch(/^\s*await touchLastLogin\(/m);
  });

  it("🔴 signs the bound account in directly — no emailed code", () => {
    expect(BOUND).toMatch(/payload = await payloadForUser\(bound\)/);
    expect(BOUND).toMatch(/auditMeta = \{ shared: true, boundTo: bound\.email, role: bound\.role \}/);
    expect(BOUND).not.toMatch(/startChallenge|codeStep|twoStep/);
    // And nothing anywhere still carries "this code came from the shared password".
    for (const src of [CODE, CODE_STEP, TWO_STEP]) expect(src).not.toMatch(/viaShared|via_shared/);
  });
});

/* ------------------------------------------------------------------ *
 * The bound account, through the real handler
 * ------------------------------------------------------------------ */

vi.mock("server-only", () => ({}));
// 🔴 Nothing here may reach a database — every module that would is faked.
vi.mock("@/db", () => ({
  get db() {
    throw new Error("route tests do not reach the database");
  },
  schema: {},
}));

let boundUser: User | null = null;
let activated = 1;
const touchLastLogin = vi.fn(async (id: string) => void id);
vi.mock("@/lib/users", () => ({
  getUserByEmail: async (email: string) => (boundUser && email === boundUser.email ? boundUser : null),
  countActivatedOperators: async () => activated,
  touchLastLogin: (id: string) => touchLastLogin(id),
  verifyCredentials: async () => null,
  allowedSlugsForUser: async () => [],
}));

const startChallenge = vi.fn(async () => {
  throw new Error("the shared password must not ask for a code");
});
vi.mock("@/lib/two-step", () => ({ startChallenge: () => startChallenge() }));

/** Never sends: if anything here reached for the email sender, the test fails. */
const sendForAgency = vi.fn(async () => {
  throw new Error("the shared password must not send an email");
});
vi.mock("@/lib/email-domains/deliver", () => ({ sendForAgency: () => sendForAgency() }));

const record = vi.fn(async (entry: unknown) => void entry);
vi.mock("@/lib/audit", () => ({
  record: (entry: unknown) => record(entry),
  requestContext: () => ({ ip: "203.0.113.9", userAgent: "vitest" }),
}));

const OPS: User = {
  id: "0b0b0b0b-0000-4000-8000-0000000000b0",
  agencyId: "00000000-0000-0000-0000-000000000001",
  email: "ops@growthguild.test",
  passwordHash: "scrypt$x",
  role: "superadmin",
  name: "Ops",
  status: "active",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  lastLoginAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  platformRole: null,
  twoStepAt: null,
};

let POST: (typeof import("./route"))["POST"];
let ipSeq = 0;
function sharedSignIn(password: string) {
  return POST(
    new NextRequest("http://localhost/api/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": `10.3.0.${++ipSeq}` },
      body: JSON.stringify({ password }),
    }),
  );
}

describe("🔴 the shared password, bound to an account", () => {
  beforeAll(async () => {
    // In a hook, not the first test: loading the route is the slow part.
    ({ POST } = await import("./route"));
  });

  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "shared-test-secret");
    vi.stubEnv("DASHBOARD_PASSWORD", "the-team-password");
    vi.stubEnv("DASHBOARD_BOOTSTRAP_EMAIL", OPS.email);
    boundUser = OPS;
    activated = 1;
    touchLastLogin.mockClear();
    startChallenge.mockClear();
    sendForAgency.mockClear();
    record.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("issues that account's session straight away, and asks for no code", async () => {
    const res = await sharedSignIn("the-team-password");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, role: "superadmin", redirect: "/" });
    expect(body).not.toHaveProperty("twoStep");

    const session = await verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value);
    expect(session).toMatchObject({ userId: OPS.id, agencyId: OPS.agencyId, role: "superadmin" });
    expect(startChallenge).not.toHaveBeenCalled();
    expect(sendForAgency).not.toHaveBeenCalled();

    expect(touchLastLogin).toHaveBeenCalledWith(OPS.id);
    expect(record.mock.calls.map(([e]) => e)).toEqual([
      expect.objectContaining({
        action: "auth.login",
        agencyId: OPS.agencyId,
        metadata: { shared: true, boundTo: OPS.email, role: "superadmin" },
      }),
    ]);
  });

  it("🔴 signs in to an unaccepted invite without making it stop looking pending", async () => {
    boundUser = { ...OPS, emailVerifiedAt: null };
    const res = await sharedSignIn("the-team-password");
    expect(res.status).toBe(200);
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBeTruthy();
    expect(touchLastLogin).not.toHaveBeenCalled();
  });

  it("is off once the bound account is disabled", async () => {
    boundUser = { ...OPS, status: "disabled" };
    const res = await sharedSignIn("the-team-password");
    expect(res.status).toBe(401);
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(record.mock.calls.map(([e]) => (e as { action: string }).action)).toEqual(["auth.shared_refused"]);
  });

  it("a wrong shared password gets nothing", async () => {
    const res = await sharedSignIn("not-it");
    expect(res.status).toBe(401);
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(touchLastLogin).not.toHaveBeenCalled();
  });
});
