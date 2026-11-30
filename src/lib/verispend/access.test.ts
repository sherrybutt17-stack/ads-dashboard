import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import type { AgencyBillingRow } from "@/db/schema";
import type { SessionPayload } from "@/lib/session";
import { BILLING_STATUSES } from "./verispend-shared";

/**
 * The Verispend gates: who must choose a plan, who is paused, who may add a
 * client — and, above all, that everyone else is exempt without a fault in
 * Verispend ever reaching them.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

let access: typeof import("./access");

const NEWCO = "aaaaaaaa-0000-4000-8000-000000000001"; // signed up after Verispend: has a row
const REFLEXION = "aaaaaaaa-0000-4000-8000-000000000002"; // existed before: no row

const run = (q: string) => harness.db.execute(sql.raw(q));

function session(role: SessionPayload["role"], agencyId = NEWCO): SessionPayload {
  return { userId: "bbbbbbbb-0000-4000-8000-000000000001", agencyId, role, slugs: [] };
}

/** A row as the pure functions see it: sign-up's defaults, then the overrides. */
function row(over: Partial<AgencyBillingRow> = {}): AgencyBillingRow {
  return {
    agencyId: NEWCO,
    ownerUserId: null,
    status: "needs_plan",
    plan: null,
    livemode: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    unitAmount: null,
    quantity: null,
    planStartedAt: null,
    trialStartedAt: null,
    trialEnd: null,
    currentPeriodEnd: null,
    cancelAt: null,
    cardBrand: null,
    cardLast4: null,
    cardExpMonth: null,
    cardExpYear: null,
    setupFeeItemId: null,
    lastCheckoutSessionId: null,
    stripeSyncedAt: null,
    createdAt: new Date("2026-11-30T00:00:00Z"),
    updatedAt: new Date("2026-11-30T00:00:00Z"),
    ...over,
  };
}

/** NEWCO's stored row, replaced. */
async function stored(set = "") {
  await run(`DELETE FROM agency_billing`);
  await run(`INSERT INTO agency_billing (agency_id) VALUES ('${NEWCO}')`);
  if (set) await run(`UPDATE agency_billing SET ${set} WHERE agency_id = '${NEWCO}'`);
}

/** NEWCO's clients, replaced: `n` of the given status. */
async function clientsOf(counts: Partial<Record<"active" | "paused" | "archived", number>>) {
  await run(`DELETE FROM clients`);
  let i = 0;
  for (const [status, n] of Object.entries(counts)) {
    for (let k = 0; k < (n ?? 0); k++, i++) {
      await run(`INSERT INTO clients (name, slug, agency_id, status) VALUES ('c${i}', 'c${i}', '${NEWCO}', '${status}')`);
    }
  }
}

beforeAll(async () => {
  harness = await createTestDb();
  access = await import("./access");
  await run(`INSERT INTO agencies (id, name, slug) VALUES ('${NEWCO}', 'Newco', 'newco'), ('${REFLEXION}', 'Reflexion', 'reflexion')`);
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("effectiveStatus", () => {
  it("is the stored status in the key's own mode", () => {
    for (const status of BILLING_STATUSES) {
      const expected = status === "incomplete_expired" ? "needs_plan" : status;
      expect(access.effectiveStatus(row({ status, livemode: false }), "test"), status).toBe(expected);
      expect(access.effectiveStatus(row({ status, livemode: true }), "live"), status).toBe(expected);
      // No customer yet, so no mode stored: the status stands.
      expect(access.effectiveStatus(row({ status, livemode: null }), "live"), status).toBe(expected);
    }
  });

  it("reads a row from the other mode as no plan at all", () => {
    for (const status of ["active", "trialing", "paused", "canceled", "past_due"]) {
      expect(access.effectiveStatus(row({ status, livemode: false }), "live"), status).toBe("needs_plan");
      expect(access.effectiveStatus(row({ status, livemode: true }), "test"), status).toBe("needs_plan");
    }
  });

  it("reads a status Stripe adds later as 'Confirming', never as a lockout", () => {
    expect(access.effectiveStatus(row({ status: "something_new", livemode: false }), "test")).toBe("incomplete");
  });
});

describe("gateFor", () => {
  it("is exempt with no row, or with Verispend off", () => {
    expect(access.gateFor(null, "test")).toEqual({ kind: "exempt" });
    expect(access.gateFor(null, "live")).toEqual({ kind: "exempt" });
    expect(access.gateFor(row({ status: "paused" }), null)).toEqual({ kind: "exempt" });
  });

  it("asks a new agency to choose a plan, offering the trial until it is used", () => {
    const fresh = row();
    expect(access.gateFor(fresh, "test")).toEqual({ kind: "needs_plan", row: fresh, trialAvailable: true });
    const used = row({ trialStartedAt: new Date("2026-11-01T00:00:00Z") });
    expect(access.gateFor(used, "test")).toEqual({ kind: "needs_plan", row: used, trialAvailable: false });
    const expired = row({ status: "incomplete_expired", livemode: false });
    expect(access.gateFor(expired, "test")).toMatchObject({ kind: "needs_plan", trialAvailable: true });
  });

  it("offers the trial again to a row from the other mode, even one that used it there", () => {
    const stale = row({ status: "active", livemode: false, trialStartedAt: new Date("2026-11-01T00:00:00Z") });
    expect(access.gateFor(stale, "live")).toEqual({ kind: "needs_plan", row: stale, trialAvailable: true });
  });

  it("blocks a paused or ended plan", () => {
    for (const status of ["paused", "canceled"] as const) {
      const r = row({ status, livemode: false });
      expect(access.gateFor(r, "test")).toEqual({ kind: "blocked", row: r, status });
    }
  });

  it("lets every other plan through, with its status", () => {
    for (const status of ["trialing", "active", "past_due", "unpaid", "incomplete"] as const) {
      const r = row({ status, livemode: false });
      expect(access.gateFor(r, "test")).toEqual({ kind: "ok", row: r, status });
    }
    expect(access.gateFor(row({ status: "something_new", livemode: false }), "test")).toMatchObject({
      kind: "ok",
      status: "incomplete",
    });
  });
});

describe("billingGateForSession", () => {
  it("gates an agency login whose agency has a row", async () => {
    await stored(`status = 'paused', livemode = false`);
    expect(await access.billingGateForSession(session("agency"))).toMatchObject({ kind: "blocked", status: "paused" });
    await stored();
    expect(await access.billingGateForSession(session("agency"))).toMatchObject({
      kind: "needs_plan",
      trialAvailable: true,
      row: { agencyId: NEWCO },
    });
  });

  it("🔴 is exempt for an agency with no row — Reflexion, Growth Guild", async () => {
    await stored();
    expect(await access.billingGateForSession(session("agency", REFLEXION))).toEqual({ kind: "exempt" });
  });

  it("🔴 is exempt for every login that is not an agency login, without reading the database", async () => {
    await stored();
    const select = vi.spyOn(harness.db, "select");
    for (const role of ["client", "superadmin", "staff"] as const) {
      expect(await access.billingGateForSession(session(role)), role).toEqual({ kind: "exempt" });
    }
    expect(await access.billingGateForSession(null)).toEqual({ kind: "exempt" });
    // The shared-password bootstrap: no agency at all.
    expect(await access.billingGateForSession(session("agency", ""))).toEqual({ kind: "exempt" });
    expect(select).not.toHaveBeenCalled();
  });

  it("🔴 is exempt with Verispend off — and Reflexion's STRIPE_SECRET_KEY never switches it on", async () => {
    await stored();
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", undefined);
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_reflexion");
    const select = vi.spyOn(harness.db, "select");
    expect(await access.billingGateForSession(session("agency"))).toEqual({ kind: "exempt" });
    expect(await access.readBillingGate(session("agency"))).toEqual({ kind: "exempt" });
    expect(select).not.toHaveBeenCalled();
  });

  it("reads the row's mode against the key's: a test-mode plan is no plan for a live key", async () => {
    await stored(`status = 'active', livemode = false`);
    expect(await access.billingGateForSession(session("agency"))).toMatchObject({ kind: "ok", status: "active" });
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "rk_live_fake");
    expect(await access.billingGateForSession(session("agency"))).toMatchObject({
      kind: "needs_plan",
      trialAvailable: true,
    });
  });

  it("readBillingGate re-reads after a write", async () => {
    await stored();
    expect(await access.readBillingGate(session("agency"))).toMatchObject({ kind: "needs_plan" });
    await run(`UPDATE agency_billing SET status = 'active', livemode = false WHERE agency_id = '${NEWCO}'`);
    expect(await access.readBillingGate(session("agency"))).toMatchObject({ kind: "ok", status: "active" });
  });
});

describe("clientCreationRefusal", () => {
  it("words each refusal as the design does", () => {
    expect(access.CLIENT_CREATION_REFUSALS).toEqual({
      needsPlan: "Choose a plan first: open Billing to start your free trial or buy a plan.",
      paused: "Your dashboards are paused. Add a card on the Billing page to add clients again.",
      canceled: "Your plan has ended. Choose a plan on the Billing page to add clients again.",
      trialCap: "Free trials cover up to 10 client accounts. To add more, contact us from Support.",
    });
  });

  it("🔴 never refuses an agency with no row, and reads nothing beyond that one row", async () => {
    await stored(`status = 'paused', livemode = false`);
    const select = vi.spyOn(harness.db, "select");
    expect(await access.clientCreationRefusal(REFLEXION)).toBeNull();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("🔴 never refuses, and reads nothing, with Verispend off", async () => {
    await stored(`status = 'paused', livemode = false`);
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", undefined);
    const select = vi.spyOn(harness.db, "select");
    expect(await access.clientCreationRefusal(NEWCO)).toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it("refuses before a plan is chosen, while paused, and once ended — each with its own words", async () => {
    await stored();
    expect(await access.clientCreationRefusal(NEWCO)).toEqual({
      status: 403,
      error: "Choose a plan first: open Billing to start your free trial or buy a plan.",
    });
    await stored(`status = 'paused', livemode = false`);
    expect(await access.clientCreationRefusal(NEWCO)).toEqual({
      status: 403,
      error: "Your dashboards are paused. Add a card on the Billing page to add clients again.",
    });
    await stored(`status = 'canceled', livemode = false`);
    expect(await access.clientCreationRefusal(NEWCO)).toEqual({
      status: 403,
      error: "Your plan has ended. Choose a plan on the Billing page to add clients again.",
    });
    // A plan from the other mode is no plan.
    await stored(`status = 'active', livemode = true`);
    expect((await access.clientCreationRefusal(NEWCO))?.error).toMatch(/^Choose a plan first/);
  });

  it("caps a trial at 10 client accounts: paused ones count, archived ones don't", async () => {
    await stored(`status = 'trialing', livemode = false`);
    const cap = { status: 403, error: "Free trials cover up to 10 client accounts. To add more, contact us from Support." };

    await clientsOf({ active: 7, paused: 2, archived: 5 }); // 9 billable
    expect(await access.clientCreationRefusal(NEWCO)).toBeNull(); // the 10th
    expect(await access.clientCreationRefusal(NEWCO, 2)).toEqual(cap); // 9 + 2 > 10

    await clientsOf({ active: 8, paused: 2, archived: 5 }); // 10 billable
    expect(await access.clientCreationRefusal(NEWCO)).toEqual(cap); // the 11th
  });

  it("never caps a paid plan, whatever its count or payment state", async () => {
    await clientsOf({ active: 30 });
    for (const status of ["active", "past_due", "unpaid", "incomplete"]) {
      await stored(`status = '${status}', livemode = false`);
      expect(await access.clientCreationRefusal(NEWCO), status).toBeNull();
    }
  });

  describe("when the database fails", () => {
    let real: typeof harness;

    beforeAll(async () => {
      real = harness;
      harness = await createTestDb();
    });

    afterAll(async () => {
      await harness.close();
      harness = real;
    });

    it("🔴 allows rather than refuses, and the gate reads exempt", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      // A trialing agency whose client count can't be read: allowed.
      await run(`INSERT INTO agency_billing (agency_id, status, livemode) VALUES ('${NEWCO}', 'trialing', false)`);
      await run(`DROP TABLE clients CASCADE`);
      expect(await access.clientCreationRefusal(NEWCO)).toBeNull();

      // No table at all: exempt everywhere, nothing thrown.
      await run(`DROP TABLE agency_billing`);
      expect(await access.clientCreationRefusal(NEWCO)).toBeNull();
      expect(await access.billingGateForSession(session("agency"))).toEqual({ kind: "exempt" });
      expect(await access.readBillingGate(session("agency"))).toEqual({ kind: "exempt" });
    });
  });
});
