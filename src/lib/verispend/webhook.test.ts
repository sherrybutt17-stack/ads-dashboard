import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import { agencyBilling, stripeEvents } from "@/db/schema";
import type { VsEvent } from "./stripe";

/**
 * One Stripe event, handled once: claimed by id, tied to an agency that has a
 * row, then turned into a refresh (or a Checkout apply). The claim table is
 * real (PGlite); what a refresh does is `sync.test.ts`'s business, so it is
 * faked here and only WHO it is called for is checked.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

const flows = vi.hoisted(() => ({
  refreshAgencyFromStripe: vi.fn(),
  applyCheckoutSession: vi.fn(),
}));
vi.mock("./sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync")>()),
  refreshAgencyFromStripe: (...a: unknown[]) => flows.refreshAgencyFromStripe(...a),
  applyCheckoutSession: (...a: unknown[]) => flows.applyCheckoutSession(...a),
}));

let webhook: typeof import("./webhook");

const NEWCO = "aaaaaaaa-0000-4000-8000-0000000000f1";
const NO_ROW = "aaaaaaaa-0000-4000-8000-0000000000f2";

let seq = 0;
function event(type: string, object: Record<string, unknown>, extra: Partial<VsEvent> = {}): VsEvent {
  seq += 1;
  return {
    id: `evt_test_${seq}`,
    type,
    livemode: false,
    created: 1_764_500_000,
    api_version: "2026-09-30.endive",
    data: { object: { object: type.split(".")[0], ...object } as VsEvent["data"]["object"] },
    ...extra,
  };
}

async function claimRow(id: string) {
  const [row] = await harness.db.select().from(stripeEvents).where(eq(stripeEvents.eventId, id));
  return row;
}

beforeAll(async () => {
  harness = await createTestDb();
  webhook = await import("./webhook");
  await harness.db.insert(agencyBilling).values({
    agencyId: NEWCO,
    status: "active",
    livemode: false,
    stripeCustomerId: "cus_newco",
    stripeSubscriptionId: "sub_newco",
  });
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(async () => {
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_verispend");
  flows.refreshAgencyFromStripe.mockReset();
  flows.refreshAgencyFromStripe.mockResolvedValue(null);
  flows.applyCheckoutSession.mockReset();
  flows.applyCheckoutSession.mockResolvedValue("applied");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await harness.db.execute(sql`DELETE FROM stripe_events`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("handleStripeEvent", () => {
  it("handles every type the endpoint subscribes to, and nothing else", () => {
    expect([...webhook.HANDLED_EVENT_TYPES]).toContain("checkout.session.completed");
    expect(webhook.HANDLED_EVENT_TYPES.has("invoice.created")).toBe(false);
  });

  it("ignores a type it does not handle without claiming it", async () => {
    const e = event("invoice.created", { id: "in_1", customer: "cus_newco" });
    expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "ignored", agencyId: null });
    expect(await claimRow(e.id)).toBeUndefined();
  });

  it("ignores an event from the other mode without claiming it", async () => {
    const e = event("invoice.paid", { id: "in_1", customer: "cus_newco" }, { livemode: true });
    expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "ignored", agencyId: null });
    expect(await claimRow(e.id)).toBeUndefined();
    expect(flows.refreshAgencyFromStripe).not.toHaveBeenCalled();
  });

  it("processes an event once: a repeat delivery is a duplicate and refreshes nothing", async () => {
    const e = event("invoice.paid", { id: "in_1", customer: "cus_newco" });
    expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "processed", agencyId: NEWCO });
    expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "duplicate", agencyId: null });
    expect(flows.refreshAgencyFromStripe).toHaveBeenCalledTimes(1);
    expect(flows.refreshAgencyFromStripe).toHaveBeenCalledWith(NEWCO, { syncQuantity: false });
    expect(await claimRow(e.id)).toMatchObject({ status: "done", agencyId: NEWCO, type: "invoice.paid" });
  });

  it("finds the agency the way each event type names it", async () => {
    const cases: Array<[VsEvent, string]> = [
      [event("customer.subscription.updated", { id: "sub_newco", customer: "cus_unknown", metadata: { verispend_agency_id: NEWCO } }), "metadata"],
      [event("customer.subscription.deleted", { id: "sub_newco", customer: "cus_newco", metadata: {} }), "customer"],
      [event("invoice.payment_failed", { id: "in_2", customer: "cus_newco" }), "invoice customer"],
      [event("customer.updated", { id: "cus_newco" }), "the customer itself"],
      [event("payment_method.attached", { id: "pm_1", customer: "cus_newco" }), "attached card"],
      [
        { ...event("payment_method.detached", { id: "pm_1", customer: null }), data: { object: { id: "pm_1", object: "payment_method", customer: null }, previous_attributes: { customer: "cus_newco" } } },
        "detached card's previous customer",
      ],
    ];
    for (const [e, how] of cases) {
      expect(await webhook.handleStripeEvent(e), how).toEqual({ outcome: "processed", agencyId: NEWCO });
    }
    expect(flows.refreshAgencyFromStripe).toHaveBeenCalledTimes(cases.length);
  });

  it("syncs the quantity on customer.subscription.created", async () => {
    await webhook.handleStripeEvent(
      event("customer.subscription.created", { id: "sub_newco", customer: "cus_newco", metadata: { verispend_agency_id: NEWCO } }),
    );
    expect(flows.refreshAgencyFromStripe).toHaveBeenCalledWith(NEWCO, { syncQuantity: true });
  });

  it("applies a completed Checkout only when its reference and metadata both name the agency", async () => {
    const ok = event("checkout.session.completed", {
      id: "cs_test_1",
      client_reference_id: NEWCO,
      metadata: { verispend_agency_id: NEWCO },
    });
    expect(await webhook.handleStripeEvent(ok)).toEqual({ outcome: "processed", agencyId: NEWCO });
    expect(flows.applyCheckoutSession).toHaveBeenCalledWith(NEWCO, "cs_test_1");

    const disagreeing = event("checkout.session.completed", {
      id: "cs_test_2",
      client_reference_id: NEWCO,
      metadata: { verispend_agency_id: NO_ROW },
    });
    expect(await webhook.handleStripeEvent(disagreeing)).toEqual({ outcome: "ignored", agencyId: null });
    expect(flows.applyCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it("🔴 ignores (and answers for) events about anyone without a row — e.g. Reflexion's live subscription", async () => {
    const reflexion = event("customer.subscription.updated", {
      id: "sub_reflexion",
      customer: "cus_reflexion",
      metadata: { gg_agency_id: "aaaaaaaa-0000-4000-8000-0000000000aa" },
    });
    const stranger = event("customer.subscription.updated", {
      id: "sub_x",
      customer: "cus_x",
      metadata: { verispend_agency_id: NO_ROW },
    });
    const notUuid = event("customer.subscription.updated", {
      id: "sub_y",
      customer: "cus_y",
      metadata: { verispend_agency_id: "not-a-uuid" },
    });
    for (const e of [reflexion, stranger, notUuid]) {
      expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "ignored", agencyId: null });
      // Claimed and finished, so a retry of it is a duplicate rather than more work.
      expect(await claimRow(e.id)).toMatchObject({ status: "done", agencyId: null });
    }
    expect(flows.refreshAgencyFromStripe).not.toHaveBeenCalled();
  });

  it("releases the claim and rethrows when processing fails, so Stripe's retry is processed", async () => {
    const e = event("invoice.paid", { id: "in_3", customer: "cus_newco" });
    flows.refreshAgencyFromStripe.mockRejectedValueOnce(new Error("Stripe timed out"));

    await expect(webhook.handleStripeEvent(e)).rejects.toThrow("Stripe timed out");
    expect(await claimRow(e.id)).toBeUndefined();

    expect(await webhook.handleStripeEvent(e)).toEqual({ outcome: "processed", agencyId: NEWCO });
  });
});
