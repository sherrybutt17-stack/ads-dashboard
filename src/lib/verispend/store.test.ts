import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";

/**
 * The Verispend store against a real Postgres (PGlite): every compare-and-set
 * is one statement, so what matters is what the database lets through — which
 * a mock cannot show.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

let store: typeof import("./store");

const NEWCO = "aaaaaaaa-0000-4000-8000-000000000001"; // signed up: has a row
const OTHERCO = "aaaaaaaa-0000-4000-8000-000000000002"; // signed up: has a row
const REFLEXION = "aaaaaaaa-0000-4000-8000-000000000003"; // existed before: no row
const OWNER = "bbbbbbbb-0000-4000-8000-000000000001";

const run = (q: string) => harness.db.execute(sql.raw(q));

async function rowOf(agencyId: string): Promise<Record<string, unknown>> {
  const res = (await run(`SELECT * FROM agency_billing WHERE agency_id = '${agencyId}'`)) as unknown as {
    rows: Record<string, unknown>[];
  };
  return res.rows[0];
}

/** A fresh row, as sign-up writes it. */
async function signedUp(agencyId: string, extra = "") {
  await run(`DELETE FROM agency_billing WHERE agency_id = '${agencyId}'`);
  await run(`INSERT INTO agency_billing (agency_id, owner_user_id) VALUES ('${agencyId}', '${OWNER}')`);
  if (extra) await run(`UPDATE agency_billing SET ${extra} WHERE agency_id = '${agencyId}'`);
}

beforeAll(async () => {
  harness = await createTestDb();
  store = await import("./store");
  for (const [id, slug] of [
    [NEWCO, "newco"],
    [OTHERCO, "otherco"],
    [REFLEXION, "reflexion"],
  ]) {
    await run(`INSERT INTO agencies (id, name, slug) VALUES ('${id}', '${slug}', '${slug}')`);
  }
  await run(
    `INSERT INTO users (id, agency_id, email, password_hash, role) VALUES ('${OWNER}', '${NEWCO}', 'o@example.com', 'h', 'agency')`,
  );
});

afterAll(async () => {
  await harness?.close();
});

/** Set by the last block, which swaps in a database without the table. */
let degraded = false;

beforeEach(async () => {
  if (degraded) return;
  await run(`DELETE FROM agency_billing`);
  await run(`DELETE FROM stripe_events`);
  await signedUp(NEWCO);
  await signedUp(OTHERCO);
});

describe("reading and writing the row", () => {
  it("reads an agency's row, and null for an agency with none — never an error", async () => {
    expect(await store.getAgencyBilling(NEWCO)).toMatchObject({
      agencyId: NEWCO,
      ownerUserId: OWNER,
      status: "needs_plan",
      stripeCustomerId: null,
    });
    expect(await store.getAgencyBilling(REFLEXION)).toBeNull();
    // The shared-password session has agencyId "": no query, no logged error.
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await store.getAgencyBilling("")).toBeNull();
    expect(await store.getAgencyBilling("not-a-uuid")).toBeNull();
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("finds the row by Stripe customer", async () => {
    await run(`UPDATE agency_billing SET stripe_customer_id = 'cus_A', livemode = false WHERE agency_id = '${NEWCO}'`);
    expect((await store.getAgencyBillingByCustomer("cus_A"))?.agencyId).toBe(NEWCO);
    expect(await store.getAgencyBillingByCustomer("cus_nobody")).toBeNull();
    expect(await store.getAgencyBillingByCustomer("")).toBeNull();
  });

  it("updates the given fields and updated_at, and never the key or created_at", async () => {
    await run(
      `UPDATE agency_billing SET created_at = '2026-01-01T00:00:00Z', updated_at = '2026-01-01T00:00:00Z' WHERE agency_id = '${NEWCO}'`,
    );
    const before = await store.getAgencyBilling(NEWCO);

    // A whole row passed as a patch still can't move the key or created_at.
    const sneaky = {
      status: "trialing",
      plan: "growth",
      quantity: 3,
      trialEnd: new Date("2026-12-14T00:00:00Z"),
      agencyId: OTHERCO,
      createdAt: new Date("2020-01-01T00:00:00Z"),
    } as unknown as Parameters<typeof store.updateAgencyBilling>[1];
    const after = await store.updateAgencyBilling(NEWCO, sneaky);

    expect(after).toMatchObject({
      agencyId: NEWCO,
      status: "trialing",
      plan: "growth",
      quantity: 3,
      trialEnd: new Date("2026-12-14T00:00:00Z"),
      createdAt: before!.createdAt,
      // Untouched fields stay as they were.
      ownerUserId: OWNER,
      stripeCustomerId: null,
    });
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
    expect((await store.getAgencyBilling(OTHERCO))?.status).toBe("needs_plan");
  });

  it("creates nothing when the agency has no row", async () => {
    expect(await store.updateAgencyBilling(REFLEXION, { status: "active" })).toBeNull();
    expect(await store.getAgencyBilling(REFLEXION)).toBeNull();
  });

  it("refuses to store more of a card than its last 4 digits", async () => {
    await expect(store.updateAgencyBilling(NEWCO, { cardLast4: "4242424242424242" })).rejects.toThrow();
    expect((await store.updateAgencyBilling(NEWCO, { cardLast4: "4242" }))?.cardLast4).toBe("4242");
  });
});

describe("setCustomerIfUnset", () => {
  it("stores the first customer, and every later caller learns that one", async () => {
    expect(await store.setCustomerIfUnset(NEWCO, "cus_first", false)).toBe("cus_first");
    expect(await store.setCustomerIfUnset(NEWCO, "cus_second", false)).toBe("cus_first");
    expect(await store.getAgencyBilling(NEWCO)).toMatchObject({ stripeCustomerId: "cus_first", livemode: false });
  });

  it("gives two racing callers the same single winner", async () => {
    const [a, b] = await Promise.all([
      store.setCustomerIfUnset(NEWCO, "cus_a", false),
      store.setCustomerIfUnset(NEWCO, "cus_b", false),
    ]);
    expect(a).toBe(b);
    expect((await store.getAgencyBilling(NEWCO))?.stripeCustomerId).toBe(a);
  });

  it("replaces a customer from the other mode, and everything that hung off it", async () => {
    await signedUp(
      NEWCO,
      `stripe_customer_id = 'cus_test', livemode = false, status = 'active', plan = 'growth',
       stripe_subscription_id = 'sub_test', stripe_price_id = 'price_test', unit_amount = 1200, quantity = 4,
       trial_started_at = now(), card_brand = 'visa', card_last4 = '4242', setup_fee_item_id = 'ii_test'`,
    );
    expect(await store.setCustomerIfUnset(NEWCO, "cus_live", true)).toBe("cus_live");
    expect(await store.getAgencyBilling(NEWCO)).toMatchObject({
      stripeCustomerId: "cus_live",
      livemode: true,
      status: "needs_plan",
      plan: null,
      stripeSubscriptionId: null,
      stripePriceId: null,
      unitAmount: null,
      quantity: null,
      trialStartedAt: null,
      cardBrand: null,
      cardLast4: null,
      setupFeeItemId: null,
      ownerUserId: OWNER,
    });
  });

  it("leaves a same-mode row's subscription alone", async () => {
    await signedUp(NEWCO, `stripe_customer_id = 'cus_1', livemode = false, stripe_subscription_id = 'sub_1', status = 'active'`);
    expect(await store.setCustomerIfUnset(NEWCO, "cus_other", false)).toBe("cus_1");
    expect(await store.getAgencyBilling(NEWCO)).toMatchObject({ stripeSubscriptionId: "sub_1", status: "active" });
  });

  it("throws for an agency with no row", async () => {
    await expect(store.setCustomerIfUnset(REFLEXION, "cus_x", false)).rejects.toThrow(/no agency_billing row/);
  });
});

describe("resetStripeLinks", () => {
  const FULL = `status = 'active', plan = 'scale', livemode = false, stripe_customer_id = 'cus_r',
    stripe_subscription_id = 'sub_r', stripe_price_id = 'price_r', unit_amount = 1800, quantity = 7,
    plan_started_at = now(), trial_started_at = now(), trial_end = now(), current_period_end = now(),
    cancel_at = now(), card_brand = 'visa', card_last4 = '4242', card_exp_month = 8, card_exp_year = 2028,
    setup_fee_item_id = 'ii_r', last_checkout_session_id = 'cs_test_r', stripe_synced_at = now()`;

  it("clears every Stripe id, card, trial and plan field, and keeps the row, owner and created_at", async () => {
    await signedUp(NEWCO, FULL);
    const before = await store.getAgencyBilling(NEWCO);
    await store.resetStripeLinks(NEWCO);
    const row = await rowOf(NEWCO);
    expect(row).toMatchObject({ agency_id: NEWCO, owner_user_id: OWNER, status: "needs_plan" });
    // Raw reads hand timestamps back as text.
    expect(new Date(String(row.created_at))).toEqual(before!.createdAt);
    for (const [k, v] of Object.entries(row)) {
      if (["agency_id", "owner_user_id", "status", "created_at", "updated_at"].includes(k)) continue;
      expect(v, k).toBeNull();
    }
    // The other agency is untouched.
    expect((await store.getAgencyBilling(OTHERCO))?.status).toBe("needs_plan");
  });

  it("with onlyIfLivemode, resets only a row still stored in that mode", async () => {
    await signedUp(NEWCO, FULL);
    await store.resetStripeLinks(NEWCO, true); // stored in test mode: not this one
    expect((await store.getAgencyBilling(NEWCO))?.stripeSubscriptionId).toBe("sub_r");
    await store.resetStripeLinks(NEWCO, false);
    expect((await store.getAgencyBilling(NEWCO))?.stripeSubscriptionId).toBeNull();
  });
});

describe("the one-time claims", () => {
  it("claimTrial: only one of two racing callers wins", async () => {
    const results = await Promise.all([store.claimTrial(NEWCO), store.claimTrial(NEWCO)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await store.getAgencyBilling(NEWCO))?.trialStartedAt).toBeInstanceOf(Date);
    expect(await store.claimTrial(NEWCO)).toBe(false);
  });

  it("releaseTrial gives a failed start back, but never a trial that started", async () => {
    expect(await store.claimTrial(NEWCO)).toBe(true);
    await store.releaseTrial(NEWCO);
    expect((await store.getAgencyBilling(NEWCO))?.trialStartedAt).toBeNull();
    expect(await store.claimTrial(NEWCO)).toBe(true);

    await store.updateAgencyBilling(NEWCO, { status: "trialing" });
    await store.releaseTrial(NEWCO);
    expect((await store.getAgencyBilling(NEWCO))?.trialStartedAt).toBeInstanceOf(Date);
    expect(await store.claimTrial(NEWCO)).toBe(false);
  });

  it("claimTrial: never once a plan exists, even with the trial unused", async () => {
    for (const status of ["active", "trialing", "past_due", "paused", "canceled", "unpaid", "incomplete"]) {
      await signedUp(NEWCO, `status = '${status}'`);
      expect(await store.claimTrial(NEWCO), status).toBe(false);
    }
    // A Checkout that expired before completing left no plan: the trial is still there.
    await signedUp(NEWCO, `status = 'incomplete_expired'`);
    expect(await store.claimTrial(NEWCO)).toBe(true);
    expect(await store.claimTrial(REFLEXION)).toBe(false);
  });

  it("claimSetupFee: only one of two racing callers wins, and the item is recorded", async () => {
    const results = await Promise.all([store.claimSetupFee(NEWCO), store.claimSetupFee(NEWCO)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await store.getAgencyBilling(NEWCO))?.setupFeeItemId).toBe("pending");

    await store.setSetupFeeItem(NEWCO, "ii_123");
    expect((await store.getAgencyBilling(NEWCO))?.setupFeeItemId).toBe("ii_123");
    expect(await store.claimSetupFee(NEWCO)).toBe(false);
  });

  it("setSetupFeeItem(null) gives back a pending claim, but never forgets a real item", async () => {
    expect(await store.claimSetupFee(NEWCO)).toBe(true);
    await store.setSetupFeeItem(NEWCO, null);
    expect((await store.getAgencyBilling(NEWCO))?.setupFeeItemId).toBeNull();
    expect(await store.claimSetupFee(NEWCO)).toBe(true);

    await store.setSetupFeeItem(NEWCO, "ii_real");
    await store.setSetupFeeItem(NEWCO, null);
    expect((await store.getAgencyBilling(NEWCO))?.setupFeeItemId).toBe("ii_real");
  });
});

describe("listSyncableBillings", () => {
  it("returns only rows with a subscription in this mode and a status that still bills or can resume", async () => {
    const rows: Array<[string, string]> = [
      ["trialing", "livemode = false, stripe_subscription_id = 'sub_trialing'"],
      ["active", "livemode = false, stripe_subscription_id = 'sub_active'"],
      ["past_due", "livemode = false, stripe_subscription_id = 'sub_past_due'"],
      ["unpaid", "livemode = false, stripe_subscription_id = 'sub_unpaid'"],
      ["paused", "livemode = false, stripe_subscription_id = 'sub_paused'"],
      ["canceled", "livemode = false, stripe_subscription_id = 'sub_canceled'"],
      ["incomplete", "livemode = false, stripe_subscription_id = 'sub_incomplete'"],
      ["needs_plan", "livemode = false"],
      ["active", "livemode = true, stripe_subscription_id = 'sub_live'"],
      ["active", "livemode = false"], // no subscription id
    ];
    await run(`DELETE FROM agency_billing`);
    for (const [i, [status, extra]] of rows.entries()) {
      const id = `cccccccc-0000-4000-8000-${String(i).padStart(12, "0")}`;
      await run(`INSERT INTO agency_billing (agency_id, status) VALUES ('${id}', '${status}')`);
      await run(`UPDATE agency_billing SET ${extra} WHERE agency_id = '${id}'`);
    }

    const test = (await store.listSyncableBillings(false)).map((r) => r.stripeSubscriptionId).sort();
    expect(test).toEqual(["sub_active", "sub_past_due", "sub_paused", "sub_trialing", "sub_unpaid"]);
    expect((await store.listSyncableBillings(true)).map((r) => r.stripeSubscriptionId)).toEqual(["sub_live"]);
  });
});

describe("billable client accounts", () => {
  beforeAll(async () => {
    const seed: Array<[string, string, string, string]> = [
      // agency, status, name, created_at
      [NEWCO, "active", "Oldest", "2026-09-01T00:00:00Z"],
      [NEWCO, "paused", "Paused one", "2026-10-01T00:00:00Z"],
      [NEWCO, "archived", "Archived one", "2026-11-01T00:00:00Z"],
      [NEWCO, "active", "Riverbend Vets", "2026-11-22T00:00:00Z"],
      [OTHERCO, "active", "Other one", "2026-11-01T00:00:00Z"],
    ];
    for (const [i, [agency, status, name, created]] of seed.entries()) {
      await run(
        `INSERT INTO clients (name, slug, agency_id, status, created_at)
         VALUES ('${name}', 'billable-${i}', '${agency}', '${status}', '${created}')`,
      );
    }
  });

  it("counts every client that is not archived — paused ones included — per agency", async () => {
    const counts = await store.billableClientCounts([NEWCO, OTHERCO, REFLEXION, "junk", NEWCO]);
    expect(counts).toEqual(
      new Map([
        [NEWCO, 3],
        [OTHERCO, 1],
      ]),
    );
    expect(await store.billableClientCounts([])).toEqual(new Map());
    expect(await store.billableClientCount(NEWCO)).toBe(3);
    expect(await store.billableClientCount(REFLEXION)).toBe(0);
  });

  it("lists them newest first, with the total beyond the limit", async () => {
    const all = await store.listBillableClients(NEWCO, 10);
    expect(all.total).toBe(3);
    expect(all.rows.map((r) => r.name)).toEqual(["Riverbend Vets", "Paused one", "Oldest"]);
    expect(all.rows[0].createdAt).toEqual(new Date("2026-11-22T00:00:00Z"));
    expect(all.rows[0].id).toMatch(/^[0-9a-f-]{36}$/);

    const two = await store.listBillableClients(NEWCO, 2);
    expect(two).toMatchObject({ total: 3 });
    expect(two.rows.map((r) => r.name)).toEqual(["Riverbend Vets", "Paused one"]);

    expect(await store.listBillableClients(NEWCO, 0)).toEqual({ total: 3, rows: [] });
    expect(await store.listBillableClients(REFLEXION, 10)).toEqual({ total: 0, rows: [] });
  });
});

describe("stripe_events", () => {
  const event = { id: "evt_1", type: "customer.subscription.updated", livemode: false };
  const eventRow = async (id: string) =>
    (
      (await run(`SELECT * FROM stripe_events WHERE event_id = '${id}'`)) as unknown as {
        rows: Array<{ status: string; attempts: number; agency_id: string | null; processed_at: string | null }>;
      }
    ).rows[0];

  it("claims a new event once; a repeat is a duplicate", async () => {
    expect(await store.claimStripeEvent(event)).toBe("claimed");
    expect(await store.claimStripeEvent(event)).toBe("duplicate");
    expect(await eventRow("evt_1")).toMatchObject({ status: "processing", attempts: 1 });
  });

  it("lets only one of two racing deliveries claim it", async () => {
    const results = await Promise.all([store.claimStripeEvent(event), store.claimStripeEvent(event)]);
    expect(results.sort()).toEqual(["claimed", "duplicate"]);
  });

  it("hands a crashed attempt (processing for over 5 minutes) to the retry", async () => {
    expect(await store.claimStripeEvent(event)).toBe("claimed");
    await run(`UPDATE stripe_events SET received_at = now() - interval '4 minutes' WHERE event_id = 'evt_1'`);
    expect(await store.claimStripeEvent(event)).toBe("duplicate"); // still being worked on
    await run(`UPDATE stripe_events SET received_at = now() - interval '6 minutes' WHERE event_id = 'evt_1'`);
    expect(await store.claimStripeEvent(event)).toBe("claimed");
    expect(await eventRow("evt_1")).toMatchObject({ status: "processing", attempts: 2 });
    expect(await store.claimStripeEvent(event)).toBe("duplicate");
  });

  it("never reclaims a handled event, however old", async () => {
    expect(await store.claimStripeEvent(event)).toBe("claimed");
    await store.finishStripeEvent("evt_1", NEWCO);
    const done = await eventRow("evt_1");
    expect(done).toMatchObject({ status: "done", agency_id: NEWCO });
    expect(Number.isNaN(Date.parse(String(done.processed_at)))).toBe(false);

    await run(`UPDATE stripe_events SET received_at = now() - interval '2 days' WHERE event_id = 'evt_1'`);
    expect(await store.claimStripeEvent(event)).toBe("duplicate");
    expect(await eventRow("evt_1")).toMatchObject({ status: "done", attempts: 1 });
  });

  it("records no agency for an event that resolved to none (or to junk)", async () => {
    await store.claimStripeEvent({ ...event, id: "evt_2" });
    await store.finishStripeEvent("evt_2", null);
    expect(await eventRow("evt_2")).toMatchObject({ status: "done", agency_id: null });
    await store.claimStripeEvent({ ...event, id: "evt_3" });
    await store.finishStripeEvent("evt_3", "not-a-uuid");
    expect(await eventRow("evt_3")).toMatchObject({ status: "done", agency_id: null });
  });

  it("releases a failed claim so Stripe's retry can take it, but never a handled one", async () => {
    expect(await store.claimStripeEvent(event)).toBe("claimed");
    await store.releaseStripeEvent("evt_1");
    expect(await eventRow("evt_1")).toBeUndefined();
    expect(await store.claimStripeEvent(event)).toBe("claimed");

    await store.finishStripeEvent("evt_1", null);
    await store.releaseStripeEvent("evt_1");
    expect(await eventRow("evt_1")).toMatchObject({ status: "done" });
  });

  it("prunes events older than the given days, and refuses less than a day", async () => {
    for (const [id, age] of [
      ["evt_old", "40 days"],
      ["evt_older", "90 days"],
      ["evt_recent", "2 days"],
      ["evt_now", "0 days"],
    ]) {
      await store.claimStripeEvent({ ...event, id });
      await run(`UPDATE stripe_events SET received_at = now() - interval '${age}' WHERE event_id = '${id}'`);
    }
    expect(await store.pruneStripeEvents(30)).toBe(2);
    const left = (await run(`SELECT event_id FROM stripe_events ORDER BY 1`)) as unknown as {
      rows: Array<{ event_id: string }>;
    };
    expect(left.rows.map((r) => r.event_id)).toEqual(["evt_now", "evt_recent"]);
    await expect(store.pruneStripeEvents(0)).rejects.toThrow(RangeError);
    await expect(store.pruneStripeEvents(Number.NaN)).rejects.toThrow(RangeError);
  });
});

describe("when the table is missing (a deploy ahead of its migration)", () => {
  let real: typeof harness;

  beforeAll(async () => {
    degraded = true;
    real = harness;
    harness = await createTestDb();
    await run(`DROP TABLE agency_billing`);
  });

  afterAll(async () => {
    await harness.close();
    harness = real;
    degraded = false;
  });

  it("🔴 reads as 'no row' for the gates, and says so in the log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(store.getAgencyBilling(NEWCO)).resolves.toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0][0])).toContain("[verispend]");
    err.mockRestore();
  });

  it("throws where the caller must retry: the webhook's lookup and every write", async () => {
    await expect(store.getAgencyBillingByCustomer("cus_x")).rejects.toThrow();
    await expect(store.updateAgencyBilling(NEWCO, { status: "active" })).rejects.toThrow();
    await expect(store.claimTrial(NEWCO)).rejects.toThrow();
  });
});
