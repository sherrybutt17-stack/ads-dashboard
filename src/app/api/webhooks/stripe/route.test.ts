import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import { agencyBilling, stripeEvents } from "@/db/schema";
import { createFakeStripe, type FakeStripe } from "@/lib/verispend/__fake__/fake-stripe";
import { __resetCatalogCacheForTests } from "@/lib/verispend/catalog";
import type { VsEvent } from "@/lib/verispend/stripe";

/**
 * Stripe's webhook, end to end: a signed request from the in-memory Stripe
 * (`__fake__/fake-stripe.ts`) through the route, the claim table and the
 * handler, into `agency_billing` — with every state re-read from the fake.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

vi.mock("@/lib/audit", () => ({
  record: async () => {},
  requestContext: () => ({ ip: null, userAgent: null }),
}));

const { POST } = await import("./route");
const start = await import("@/lib/verispend/start");
const sync = await import("@/lib/verispend/sync");

const OWNER = "bbbbbbbb-0000-4000-8000-000000000301";
let fake: FakeStripe;

const deliver = (event: VsEvent, opts: { secret?: string; timestampSec?: number } = {}) =>
  POST(new NextRequest(fake.webhookRequest(event, opts)));

async function deliverAll(): Promise<Array<{ type: string; status: number; outcome?: string }>> {
  const out: Array<{ type: string; status: number; outcome?: string }> = [];
  for (const event of fake.takeEvents()) {
    const res = await deliver(event);
    const body = (await res.json()) as { outcome?: string };
    out.push({ type: event.type, status: res.status, outcome: body.outcome });
  }
  return out;
}

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

async function claims() {
  return harness.db.select().from(stripeEvents);
}

let agencySeq = 0;
async function newAgency(clients = 0): Promise<string> {
  agencySeq += 1;
  const id = `aaaaaaaa-0000-4000-8000-${String(300 + agencySeq).padStart(12, "0")}`;
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${id}, ${`Hook ${agencySeq}`}, ${`hook-${agencySeq}`})`);
  await harness.db.insert(agencyBilling).values({ agencyId: id, ownerUserId: OWNER });
  for (let i = 0; i < clients; i++) {
    await harness.db.execute(
      sql`INSERT INTO clients (name, slug, agency_id, status) VALUES (${`C${i}`}, ${`hook-${agencySeq}-${i}`}, ${id}, 'active')`,
    );
  }
  return id;
}

/** A hand-made event, for the cases where what Stripe holds does not matter. */
function handMade(type: string, object: Record<string, unknown>, livemode = false): VsEvent {
  return {
    id: `evt_hand_${Math.random().toString(36).slice(2)}`,
    type,
    livemode,
    created: Math.floor(Date.now() / 1000),
    api_version: "2026-09-30.endive",
    data: { object: { object: type.split(".")[0], ...object } as VsEvent["data"]["object"] },
  };
}

beforeAll(async () => {
  harness = await createTestDb();
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES ('aaaaaaaa-0000-4000-8000-000000000300', 'Owner home', 'owner-home')`);
  await harness.db.execute(
    sql`INSERT INTO users (id, agency_id, email, password_hash, role) VALUES (${OWNER}, 'aaaaaaaa-0000-4000-8000-000000000300', 'owner@hook.test', 'x', 'agency')`,
  );
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(async () => {
  fake = createFakeStripe();
  fake.seedCatalog();
  vi.stubGlobal("fetch", fake.fetch);
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("VERISPEND_STRIPE_WEBHOOK_SECRET", fake.webhookSecret);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dash.example.test");
  __resetCatalogCacheForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await harness.db.execute(sql`DELETE FROM stripe_events`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/webhooks/stripe", () => {
  it("🔴 a bad or missing signature is a 400, and nothing is written", async () => {
    const e = handMade("invoice.paid", { id: "in_1", customer: "cus_1" });

    expect((await deliver(e, { secret: "whsec_not_the_secret" })).status).toBe(400);
    expect((await deliver(e, { timestampSec: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(400);
    const unsigned = await POST(
      new NextRequest("https://dash.example.test/api/webhooks/stripe", { method: "POST", body: JSON.stringify(e) }),
    );
    expect(unsigned.status).toBe(400);
    // Signed, but a body changed after signing.
    const signed = fake.webhookRequest(e);
    const tampered = await POST(
      new NextRequest(signed.url, {
        method: "POST",
        headers: signed.headers,
        body: JSON.stringify({ ...e, type: "customer.subscription.deleted" }),
      }),
    );
    expect(tampered.status).toBe(400);

    expect(await claims()).toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });

  it("is a 503 (Stripe retries later) until the webhook secret is configured", async () => {
    vi.stubEnv("VERISPEND_STRIPE_WEBHOOK_SECRET", "");
    const res = await deliver(handMade("invoice.paid", { id: "in_1", customer: "cus_1" }));
    expect(res.status).toBe(503);
    expect(await claims()).toEqual([]);
  });

  it("a live-mode event with a test key is answered 200 and ignored, unclaimed", async () => {
    const res = await deliver(handMade("customer.subscription.updated", { id: "sub_live", customer: "cus_live" }, true));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "ignored" });
    expect(await claims()).toEqual([]);
  });

  it("🔴 an event for a customer not in agency_billing (a gg_agency_id subscription) is ignored, with no Stripe write", async () => {
    const res = await deliver(
      handMade("customer.subscription.updated", {
        id: "sub_reflexion",
        customer: "cus_reflexion",
        status: "active",
        metadata: { gg_agency_id: "aaaaaaaa-0000-4000-8000-0000000000aa" },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "ignored" });
    expect(fake.requests).toHaveLength(0);
  });

  it("a good signature is processed; the same event again is a duplicate, with a single Stripe read", async () => {
    const agency = await newAgency();
    await start.startTrial({ agencyId: agency, userId: OWNER, plan: "growth" });
    const subId = (await rowOf(agency)).stripeSubscriptionId!;
    const created = fake.takeEvents().find((e) => e.type === "customer.subscription.created")!;
    const reads = () => fake.requests.filter((r) => r.method === "GET" && r.path === `/subscriptions/${subId}`).length;

    const first = await deliver(created);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, outcome: "processed" });
    expect(reads()).toBe(1);

    const second = await deliver(created);
    expect(await second.json()).toEqual({ received: true, outcome: "duplicate" });
    expect(reads()).toBe(1);
    expect(await claims()).toEqual([expect.objectContaining({ eventId: created.id, status: "done", agencyId: agency })]);
  });

  it("a processing failure is a 500 with the claim released, and Stripe's retry is processed", async () => {
    const agency = await newAgency();
    await start.startTrial({ agencyId: agency, userId: OWNER, plan: "growth" });
    const created = fake.takeEvents().find((e) => e.type === "customer.subscription.created")!;

    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const failed = await deliver(created);
    expect(failed.status).toBe(500);
    expect(await claims()).toEqual([]);

    vi.stubGlobal("fetch", fake.fetch);
    expect(await (await deliver(created)).json()).toEqual({ received: true, outcome: "processed" });
  });

  it("checkout.session.completed: an active row, the quantity synced, exactly one setup-fee item even after the return page", async () => {
    const agency = await newAgency(3);
    const { url } = await start.startCheckout({ agencyId: agency, userId: OWNER, plan: "growth" });
    const sessionId = url.split("/").pop()!;
    // A fourth client while the Checkout page was open: Stripe has 3, the agency 4.
    await harness.db.execute(
      sql`INSERT INTO clients (name, slug, agency_id, status) VALUES ('Late', ${`late-${agency.slice(-3)}`}, ${agency}, 'active')`,
    );
    const { subscription } = fake.completeCheckout(sessionId);
    expect(subscription.items.data[0].quantity).toBe(3);

    // The return page usually gets there first.
    expect(await sync.applyCheckoutSession(agency, sessionId)).toBe("applied");
    const results = await deliverAll();

    expect(results.map((r) => r.status)).toEqual(results.map(() => 200));
    expect(results.find((r) => r.type === "checkout.session.completed")?.outcome).toBe("processed");
    const row = await rowOf(agency);
    expect(row).toMatchObject({
      status: "active",
      plan: "growth",
      stripeSubscriptionId: subscription.id,
      quantity: 4,
      cardLast4: "4242",
      lastCheckoutSessionId: null,
    });
    expect(row.planStartedAt).toBeInstanceOf(Date);
    expect(fake.object(subscription.id)?.items.data[0].quantity).toBe(4);
    expect(fake.list("invoiceitem")).toHaveLength(1);
    // Never a proration: every quantity change says so.
    for (const r of fake.requests.filter((x) => x.path.startsWith("/subscription_items/"))) {
      expect(r.form.proration_behavior).toBe("none");
      expect(r.idempotencyKey).toBeNull();
    }
  });

  it("a trial that ends without a card is paused; a card added later resumes it on the same 1st", async () => {
    const agency = await newAgency(1);
    await start.startTrial({ agencyId: agency, userId: OWNER, plan: "starter" });
    const row = await rowOf(agency);
    const subId = row.stripeSubscriptionId!;
    const anchor = fake.object(subId)!.billing_cycle_anchor;
    fake.takeEvents();

    fake.endTrial(subId);
    await deliverAll();
    expect((await rowOf(agency)).status).toBe("paused");

    fake.attachCard(row.stripeCustomerId!);
    const results = await deliverAll();
    expect(results.map((r) => r.type)).toEqual(expect.arrayContaining(["customer.updated"]));

    const resumes = fake.requests.filter((r) => r.method === "POST" && r.path === `/subscriptions/${subId}/resume`);
    expect(resumes).toHaveLength(1);
    expect(resumes[0].form).toMatchObject({ "billing_cycle_anchor[type]": "unchanged", proration_behavior: "none" });
    expect(fake.object(subId)!.billing_cycle_anchor).toBe(anchor);
    expect(await rowOf(agency)).toMatchObject({ status: "active", cardLast4: "4242" });
  });
});
