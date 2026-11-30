import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import { agencyBilling, clients } from "@/db/schema";
import { createFakeStripe, type FakeStripe } from "./__fake__/fake-stripe";
import { __resetCatalogCacheForTests } from "./catalog";
import { firstOfNextMonthUtc } from "./verispend-shared";
import type { SessionPayload } from "@/lib/session";

/**
 * The whole story in one process (design §8.3): PGlite for the database, the
 * in-memory Stripe for Stripe, and the real routes in between — the billing
 * routes, the webhook, the cron, and the clients routes whose gates and
 * `after()` quantity syncs are what an agency actually meets.
 *
 * `after()` needs a request scope Next provides at runtime; here its tasks are
 * collected and run where the test says, which is also where a real response
 * would have finished.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", async () => {
  const roles = await import("@/lib/roles");
  const { NextResponse } = await import("next/server");
  const drizzle = await import("drizzle-orm");
  const schema = await import("@/db/schema");
  return {
    getSessionUser: async () => signedIn.session,
    isAgencyOperator: (s: { role?: string } | null) => roles.isOperatorRole(s?.role),
    isSuperadmin: (s: { role?: string } | null) => roles.isPlatformRole(s?.role),
    // The real one also checks role and grants; for an agency login it is "a client of my agency".
    requireClient: async (id: string) => {
      const session = signedIn.session as SessionPayload | null;
      const [client] = await harness.db.select().from(schema.clients).where(drizzle.eq(schema.clients.id, id));
      if (!session || !client || client.agencyId !== session.agencyId) {
        return { denied: NextResponse.json({ error: "Not found" }, { status: 404 }) };
      }
      return { client, session };
    },
  };
});

vi.mock("@/lib/audit", () => ({
  record: async () => {},
  requestContext: () => ({ ip: null, userAgent: null }),
}));

const afterTasks = vi.hoisted(() => [] as Array<() => unknown>);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: unknown) => {
    afterTasks.push(typeof task === "function" ? (task as () => unknown) : () => task);
  },
}));

const clientsRoute = await import("@/app/api/clients/route");
const clientRoute = await import("@/app/api/clients/[id]/route");
const trialRoute = await import("@/app/api/agency/billing/trial/route");
const checkoutRoute = await import("@/app/api/agency/billing/checkout/route");
const webhookRoute = await import("@/app/api/webhooks/stripe/route");
const cronRoute = await import("@/app/api/cron/verispend/route");
const { loadBillingSummary } = await import("./summary");
const { applyCheckoutSession } = await import("./sync");
const { billingGateForSession } = await import("./access");

const NEWCO = "aaaaaaaa-0000-4000-8000-000000000501"; // buys now
const TRIALCO = "aaaaaaaa-0000-4000-8000-000000000502"; // takes the free trial
const CAPCO = "aaaaaaaa-0000-4000-8000-000000000503"; // meets the trial's cap
const REFLEXION = "aaaaaaaa-0000-4000-8000-000000000504"; // existed before: no row
const OWNER = "bbbbbbbb-0000-4000-8000-000000000501";

let fake: FakeStripe;

const session = (agencyId: string): SessionPayload => ({ userId: OWNER, agencyId, role: "agency", slugs: [] });

async function runAfterTasks() {
  while (afterTasks.length) await afterTasks.shift()!();
}

const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function addClient(agencyId: string, name: string): Promise<{ status: number; body: Record<string, unknown> }> {
  signedIn.session = session(agencyId);
  const res = await clientsRoute.POST(new NextRequest("https://dash.example.test/api/clients", json({ name })));
  await runAfterTasks();
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function setClientStatus(agencyId: string, id: string, status: string) {
  signedIn.session = session(agencyId);
  const res = await clientRoute.PATCH(
    new NextRequest(`https://dash.example.test/api/clients/${id}`, { ...json({ status }), method: "PATCH" }),
    { params: Promise.resolve({ id }) },
  );
  await runAfterTasks();
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function deliverAll() {
  for (const event of fake.takeEvents()) {
    const res = await webhookRoute.POST(new NextRequest(fake.webhookRequest(event)));
    expect(res.status, event.type).toBe(200);
  }
}

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

const stripeQuantity = async (agencyId: string) =>
  fake.object((await rowOf(agencyId)).stripeSubscriptionId!)!.items.data[0].quantity as number;

beforeAll(async () => {
  harness = await createTestDb();
  for (const [id, name] of [
    [NEWCO, "Newco"],
    [TRIALCO, "Trialco"],
    [CAPCO, "Capco"],
    [REFLEXION, "Reflexion Digital"],
  ]) {
    await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${id}, ${name}, ${name.toLowerCase().replace(/\W+/g, "-")})`);
  }
  await harness.db.execute(
    sql`INSERT INTO users (id, agency_id, email, password_hash, role) VALUES (${OWNER}, ${NEWCO}, 'owner@newco.test', 'x', 'agency')`,
  );
  // What sign-up writes for an agency created after Verispend shipped. Reflexion gets nothing.
  for (const id of [NEWCO, TRIALCO, CAPCO]) {
    await harness.db.insert(agencyBilling).values({ agencyId: id, ownerUserId: OWNER });
  }

  fake = createFakeStripe();
  fake.seedCatalog();
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  vi.stubGlobal("fetch", fake.fetch);
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("VERISPEND_STRIPE_WEBHOOK_SECRET", fake.webhookSecret);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dash.example.test");
  vi.stubEnv("CRON_SECRET", "s3cret");
  __resetCatalogCacheForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Verispend, end to end", () => {
  it("🔴 an agency from before Verispend adds clients exactly as before, and Stripe never hears of it", async () => {
    const before = fake.requests.length;
    const added = await addClient(REFLEXION, "Aloha Laser");
    expect(added.status).toBe(201);
    expect(fake.requests.length).toBe(before);
    expect(await rowOf(REFLEXION)).toBeUndefined();
  });

  it("buy now: plan page → Checkout → webhook → active; clients move Stripe's quantity; the cron agrees; the Billing page adds up", async () => {
    // A new agency cannot add a client before choosing a plan.
    const early = await addClient(NEWCO, "Too early");
    expect(early.status).toBe(403);
    expect(early.body.error).toBe("Choose a plan first: open Billing to start your free trial or buy a plan.");

    signedIn.session = session(NEWCO);
    const opened = await checkoutRoute.POST(
      new NextRequest("https://dash.example.test/api/agency/billing/checkout", json({ plan: "growth" })),
    );
    expect(opened.status).toBe(200);
    const { url } = (await opened.json()) as { url: string };
    const sessionId = url.split("/").pop()!;
    expect((await rowOf(NEWCO)).lastCheckoutSessionId).toBe(sessionId);

    fake.completeCheckout(sessionId, { card: "4242" });
    await deliverAll();

    let row = await rowOf(NEWCO);
    expect(row).toMatchObject({ status: "active", plan: "growth", quantity: 0, cardLast4: "4242", lastCheckoutSessionId: null });
    // Checkout needed at least 1; the real count (none yet) replaced it.
    expect(await stripeQuantity(NEWCO)).toBe(0);
    expect(fake.list("invoiceitem").filter((i) => i.subscription === row.stripeSubscriptionId)).toHaveLength(1);
    // The return page arriving after the webhook changes nothing.
    expect(await applyCheckoutSession(NEWCO, sessionId)).toBe("applied");
    expect(fake.list("invoiceitem").filter((i) => i.subscription === row.stripeSubscriptionId)).toHaveLength(1);

    // Three clients, each synced as it is added; one archived.
    const ids: string[] = [];
    for (const name of ["Riverbend Vets", "Harbor Dental", "Summit Roofing"]) {
      const added = await addClient(NEWCO, name);
      expect(added.status).toBe(201);
      ids.push((added.body.client as { id: string }).id);
    }
    expect(await stripeQuantity(NEWCO)).toBe(3);
    expect((await setClientStatus(NEWCO, ids[0], "archived")).status).toBe(200);
    expect(await stripeQuantity(NEWCO)).toBe(2);
    // Paused still counts.
    expect((await setClientStatus(NEWCO, ids[1], "paused")).status).toBe(200);
    expect(await stripeQuantity(NEWCO)).toBe(2);

    // The daily safety net finds nothing to change.
    const cron = await cronRoute.GET(
      new NextRequest("https://dash.example.test/api/cron/verispend", { headers: { authorization: "Bearer s3cret" } }),
    );
    expect(await cron.json()).toEqual({ ok: true, deferred: 0, results: [{ status: "unchanged" }] });
    row = await rowOf(NEWCO);
    expect(row.quantity).toBe(2);

    // What the Billing page shows.
    const view = await loadBillingSummary(NEWCO);
    const nextFirst = firstOfNextMonthUtc(new Date(fake.now() * 1000)).toISOString();
    expect(view).toMatchObject({
      testMode: true,
      status: "active",
      plan: { id: "growth", name: "Growth", unitAmount: 1200, aiRunsIncluded: 40 },
      clientAccounts: 2,
      monthlyAmount: 2400,
      trialEnd: null,
      nextBillDate: nextFirst,
      nextBillAmount: 2400,
      cancelAt: null,
      card: { brand: "Visa", last4: "4242" },
      setupFeeWaived: { amount: 150000 },
      billedClientsTotal: 2,
      stripeError: false,
      canManage: true,
    });
    expect(view.billedClients.map((c) => c.name).sort()).toEqual(["Harbor Dental", "Summit Roofing"]);
    for (const c of view.billedClients) expect(c).toMatchObject({ billedFrom: nextFirst, monthly: 1200 });
  });

  it("free trial: no card → paused at the end → blocked → a card resumes it on the same 1st → clients again", async () => {
    signedIn.session = session(TRIALCO);
    const started = await trialRoute.POST(
      new NextRequest("https://dash.example.test/api/agency/billing/trial", json({ plan: "starter" })),
    );
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ ok: true, redirect: "/billing?started=trial" });
    expect((await addClient(TRIALCO, "First client")).status).toBe(201);
    expect(await stripeQuantity(TRIALCO)).toBe(1);

    const subId = (await rowOf(TRIALCO)).stripeSubscriptionId!;
    const anchor = fake.object(subId)!.billing_cycle_anchor;
    await deliverAll();
    fake.endTrial(subId);
    await deliverAll();

    expect((await rowOf(TRIALCO)).status).toBe("paused");
    expect(await billingGateForSession(session(TRIALCO))).toMatchObject({ kind: "blocked", status: "paused" });
    const blocked = await addClient(TRIALCO, "Second client");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("Your dashboards are paused. Add a card on the Billing page to add clients again.");

    // The agency adds a card on Stripe's page.
    fake.attachCard((await rowOf(TRIALCO)).stripeCustomerId!);
    await deliverAll();

    expect(await rowOf(TRIALCO)).toMatchObject({ status: "active", cardLast4: "4242" });
    expect(fake.object(subId)!.billing_cycle_anchor).toBe(anchor);
    expect(await billingGateForSession(session(TRIALCO))).toMatchObject({ kind: "ok", status: "active" });
    expect((await addClient(TRIALCO, "Second client")).status).toBe(201);
    expect(await stripeQuantity(TRIALCO)).toBe(2);
  });

  it("the trial covers 10 client accounts: an 11th is refused, by adding or by bringing one back", async () => {
    signedIn.session = session(CAPCO);
    const started = await trialRoute.POST(
      new NextRequest("https://dash.example.test/api/agency/billing/trial", json({ plan: "growth" })),
    );
    expect(started.status).toBe(200);
    for (let i = 0; i < 9; i++) {
      await harness.db.execute(
        sql`INSERT INTO clients (name, slug, agency_id, status) VALUES (${`Cap ${i}`}, ${`cap-${i}`}, ${CAPCO}, 'active')`,
      );
    }
    const tenth = await addClient(CAPCO, "Tenth");
    expect(tenth.status).toBe(201);

    const eleventh = await addClient(CAPCO, "Eleventh");
    expect(eleventh.status).toBe(403);
    expect(eleventh.body.error).toBe("Free trials cover up to 10 client accounts. To add more, contact us from Support.");

    // Archive one (9), add one (10), then bringing the archived one back would be 11.
    const [first] = await harness.db.select().from(clients).where(eq(clients.slug, "cap-0"));
    expect((await setClientStatus(CAPCO, first.id, "archived")).status).toBe(200);
    expect((await addClient(CAPCO, "Replacement")).status).toBe(201);
    const back = await setClientStatus(CAPCO, first.id, "active");
    expect(back.status).toBe(403);
    expect(back.body.error).toBe("Free trials cover up to 10 client accounts. To add more, contact us from Support.");
    expect(await stripeQuantity(CAPCO)).toBe(10);
  });
});
