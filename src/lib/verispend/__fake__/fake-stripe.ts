/* eslint-disable @typescript-eslint/no-explicit-any -- a test double of Stripe's loosely-typed JSON */
/**
 * An in-memory Stripe for local end-to-end tests of Verispend billing (design §8.3).
 *
 * 🔴 Tests and local runs only. It refuses to load when NODE_ENV is
 * "production", and `setup.test.ts` fails if any non-test app file imports it.
 *
 *   in vitest:        const fake = createFakeStripe({ now: <unix seconds, optional> });
 *                     fake.seedCatalog();                 // plans, setup fee, coupon, portal settings
 *                     vi.stubGlobal("fetch", fake.fetch);
 *                     vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
 *   behind node:http: scripts/verispend-fake-stripe.ts (127.0.0.1:12111)
 *
 * Test helpers (what a customer or the passage of time does at Stripe):
 *   completeCheckout(sessionId, { card: "4242" })  pays on the Checkout page
 *   attachCard(customerId)                         the portal's "add a card"
 *   endTrial(subscriptionId)                       paused without a card, active with one
 *   advanceToNextFirst() / advanceTo(unixSeconds)  ends trials, bills what falls due
 *   takeEvents()                                   the subscribed events since the last take
 *   webhookRequest(event)                          a signed POST for the webhook route
 *   requests / writes() / object(id) / list(kind)  what was asked, and what is stored
 *
 * It implements exactly the endpoints Verispend calls (billing-ops.ts,
 * catalog.ts, setup.ts and its --simulate), records every request, and
 * enforces the Stripe rules this code relies on:
 *   - 401 for anything but a test key (sk_test_ / rk_test_)
 *   - 400 without the Stripe-Version header (or with another version)
 *   - 400 for the payment-method-types list on Checkout (a 400 since 2026-09-30.endive)
 *   - idempotent replay: the same Idempotency-Key with the same body returns
 *     the first answer (header `Idempotent-Replayed: true`); with a different
 *     body it is a 400 idempotency_error, as at Stripe
 *
 * What it does NOT prove: Stripe's own judgement on the open questions
 * (quantity 0 on an item, a trial anchor more than a month out, Checkout with
 * quantity 0). The fake ACCEPTS the first two and REFUSES the last, which is
 * what the design assumes; `scripts/verispend-stripe-setup.ts --simulate`
 * asks the real sandbox.
 *
 * Billing model (enough for the app's story, not Stripe's full engine):
 *   - a trial ends at trial_end: with a card → active, without one →
 *     `trial_settings.end_behavior.missing_payment_method` (pause/cancel/active)
 *   - an active or past_due subscription is invoiced on its anchor and every
 *     month after, in advance, for its items × quantity plus pending invoice items
 *   - an invoice with a card on file is paid; without one it stays open and
 *     the subscription goes past_due
 *   - a paused subscription is never invoiced; resuming keeps the anchor
 *     and skips the months it was paused
 */
import { STRIPE_API_VERSION } from "@/lib/stripe/client";
import {
  APP_META,
  METER_EVENT_NAME,
  OTHER_PRODUCT_IDS,
  PLAN_LOOKUP_KEYS,
  PLAN_PRODUCT_IDS,
  SETUP_WAIVER_COUPON,
  WEBHOOK_EVENTS,
} from "../config";
import { SETUP_COUPON, SETUP_PORTAL, SETUP_PRICES, SETUP_PRODUCTS } from "../setup";
import { signStripePayload } from "../signature";
import type { VsEvent } from "../stripe";
import { VERISPEND_PLAN_IDS, type VerispendPlanId } from "../verispend-shared";

if (process.env.NODE_ENV === "production") {
  throw new Error("The fake Stripe is for tests and local runs only. It must never load in production.");
}

type Obj = Record<string, any>;

export interface FakeRequest {
  method: string;
  /** Without the /v1 prefix: "/customers", "/subscriptions/sub_…". */
  path: string;
  /** The decoded form body (POST) or query (GET, DELETE), flat: {"items[0][price]": "price_…"}. */
  form: Record<string, string>;
  /** The same, nested: { items: [{ price: "price_…" }] }. Every leaf is a string. */
  params: Obj;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  idempotencyKey: string | null;
  /** What the fake answered. */
  status: number;
}

export interface FakeStripeOptions {
  /** The fake's clock, unix seconds. Default: the real time when it was made. */
  now?: number;
  /** Where `deliverPending()` posts signed events, e.g. http://localhost:3000/api/webhooks/stripe. */
  webhookUrl?: string;
  /** The `whsec_…` it signs events with. Default "whsec_fake". */
  webhookSecret?: string;
  /** Origin of the Checkout and portal page links. Default: the origin of the request that made them. */
  publicUrl?: string;
}

const PMT = ["payment", "method", "types"].join("_");

const DAY = 86_400;

class FakeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly type = "invalid_request_error",
    readonly param?: string,
  ) {
    super(message);
    this.name = "FakeStripeError";
  }
}

const missing = (what: string, id: string, param?: string) =>
  new FakeError(404, `No such ${what}: '${id}'`, "resource_missing", "invalid_request_error", param);
const invalid = (message: string, param?: string, code = "parameter_invalid") =>
  new FakeError(400, message, code, "invalid_request_error", param);

/* ------------------------------------------------------------------ *
 * Form decoding
 * ------------------------------------------------------------------ */

function decodeForm(text: string): { flat: Record<string, string>; nested: Obj } {
  const flat: Record<string, string> = {};
  const root: Obj = {};
  for (const [key, value] of new URLSearchParams(text)) {
    flat[key] = value;
    const path = key.replace(/\]/g, "").split("[");
    let cur: Obj = root;
    for (let i = 0; i < path.length - 1; i++) {
      const k = path[i] === "" ? String(Object.keys(cur).length) : path[i];
      if (typeof cur[k] !== "object" || cur[k] === null) cur[k] = {};
      cur = cur[k];
    }
    const last = path[path.length - 1];
    cur[last === "" ? String(Object.keys(cur).length) : last] = value;
  }
  return { flat, nested: arrays(root) };
}

/** Objects whose keys are all 0..n-1 become arrays. */
function arrays(v: any): any {
  if (typeof v !== "object" || v === null) return v;
  const keys = Object.keys(v);
  const out: Obj = {};
  for (const k of keys) out[k] = arrays(v[k]);
  if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
    return keys
      .map(Number)
      .sort((a, b) => a - b)
      .map((i) => out[String(i)]);
  }
  return out;
}

const num = (v: unknown): number | null => (v === undefined || v === null || v === "" ? null : Number(v));
const bool = (v: unknown): boolean | null => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);
const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** "true"/"false" leaves → booleans (portal configurations). */
function deepBool(v: any): any {
  if (v === "true") return true;
  if (v === "false") return false;
  if (Array.isArray(v)) return v.map(deepBool);
  if (typeof v === "object" && v !== null) {
    const out: Obj = {};
    for (const [k, x] of Object.entries(v)) out[k] = deepBool(x);
    return out;
  }
  return v;
}

/** Deep merge for updates: objects merge, everything else (arrays included) replaces. */
function merge(into: Obj, from: Obj): Obj {
  for (const [k, v] of Object.entries(from)) {
    if (v && typeof v === "object" && !Array.isArray(v) && into[k] && typeof into[k] === "object" && !Array.isArray(into[k])) {
      merge(into[k], v);
    } else {
      into[k] = clone(v);
    }
  }
  return into;
}

/** Stripe's metadata update: a key set to "" is removed. */
function mergeMetadata(current: Record<string, string>, update: unknown): Record<string, string> {
  if (update === "") return {};
  if (!update || typeof update !== "object") return current;
  const out = { ...current };
  for (const [k, v] of Object.entries(update as Obj)) {
    if (v === "" || v === null) delete out[k];
    else out[k] = String(v);
  }
  return out;
}

function addMonthsUtc(sec: number, n: number): number {
  const d = new Date(sec * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const daysInTarget = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return (
    Date.UTC(y, m, Math.min(d.getUTCDate(), daysInTarget), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) /
    1000
  );
}

/** The next moment after `now` matching a billing_cycle_anchor_config. */
function anchorFromConfig(now: number, cfg: Obj): number {
  const day = num(cfg.day_of_month) ?? 1;
  const hour = num(cfg.hour) ?? 0;
  const minute = num(cfg.minute) ?? 0;
  const second = num(cfg.second) ?? 0;
  const d = new Date(now * 1000);
  for (let i = 0; i < 3; i++) {
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + i;
    const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const at = Date.UTC(y, m, Math.min(day, dim), hour, minute, second) / 1000;
    if (at > now) return at;
  }
  throw new Error("unreachable");
}

const TEST_CARDS: Record<string, { brand: string; last4: string }> = {
  pm_card_visa: { brand: "visa", last4: "4242" },
  pm_card_mastercard: { brand: "mastercard", last4: "4444" },
  pm_card_amex: { brand: "amex", last4: "8431" },
};

const BRAND_BY_LAST4: Record<string, string> = { "4242": "visa", "4444": "mastercard", "8431": "amex", "0005": "amex" };

/* ------------------------------------------------------------------ *
 * The fake
 * ------------------------------------------------------------------ */

export class FakeStripe {
  /** Every request, in order. */
  readonly requests: FakeRequest[] = [];
  /** Every event emitted, in order. */
  readonly events: VsEvent[] = [];
  readonly webhookSecret: string;

  private pending: VsEvent[] = [];
  private clock: number;
  private seq = 0;
  private readonly objects = new Map<string, Obj>();
  private readonly idempotent = new Map<string, { fingerprint: string; status: number; body: unknown }>();
  private readonly webhookSecrets = new Map<string, string>();
  private readonly couponAppliesTo = new Map<string, Obj>();

  constructor(private readonly opts: FakeStripeOptions = {}) {
    this.clock = opts.now ?? Math.floor(Date.now() / 1000);
    this.webhookSecret = opts.webhookSecret ?? "whsec_fake";
  }

  /** A `fetch` stand-in: `vi.stubGlobal("fetch", fake.fetch)`. */
  readonly fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    this.handle(input instanceof Request && !init ? input : new Request(input, init));

  /** The fake's clock (unix seconds), used for objects not on a test clock. */
  now(): number {
    return this.clock;
  }

  /* ---------------------------- HTTP ------------------------------ */

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    const raw = req.method === "POST" ? await req.text() : url.search.replace(/^\?/, "");
    const { flat, nested } = decodeForm(raw);
    const path = url.pathname.replace(/^\/v1(?=\/)/, "");
    const record: FakeRequest = {
      method: req.method,
      path,
      form: flat,
      params: nested,
      headers,
      idempotencyKey: headers["idempotency-key"] ?? null,
      status: 0,
    };
    this.requests.push(record);

    let status = 200;
    let body: unknown;
    let replayed = false;
    try {
      if (!url.pathname.startsWith("/v1/")) throw new FakeError(404, `Unrecognized request URL (${req.method}: ${url.pathname}).`);
      const auth = headers.authorization ?? "";
      if (!/^Bearer (sk|rk)_test_\S+$/.test(auth)) {
        throw new FakeError(401, "Invalid API Key provided. The fake Stripe only accepts test keys.", undefined, "invalid_request_error");
      }
      if (headers["stripe-version"] !== STRIPE_API_VERSION) {
        throw invalid(`Stripe-Version must be sent and be ${STRIPE_API_VERSION}.`, undefined, "api_version_invalid");
      }
      const key = record.idempotencyKey;
      const fingerprint = `${req.method} ${path} ${raw}`;
      const saved = key && req.method === "POST" ? this.idempotent.get(key) : undefined;
      if (saved) {
        if (saved.fingerprint !== fingerprint) {
          throw new FakeError(
            400,
            "Keys for idempotent requests can only be used with the same parameters they were first used with.",
            undefined,
            "idempotency_error",
          );
        }
        status = saved.status;
        body = clone(saved.body);
        replayed = true;
      } else {
        body = this.route(req.method, path, nested, url);
        if (key && req.method === "POST") this.idempotent.set(key, { fingerprint, status, body: clone(body) });
      }
    } catch (err) {
      if (!(err instanceof FakeError)) throw err;
      status = err.status;
      body = { error: { type: err.type, code: err.code, message: err.message, param: err.param } };
    }
    record.status = status;
    const resHeaders: Record<string, string> = { "content-type": "application/json" };
    if (replayed) resHeaders["idempotent-replayed"] = "true";
    return new Response(JSON.stringify(body), { status, headers: resHeaders });
  }

  private route(method: string, path: string, p: Obj, url: URL): unknown {
    const m = (re: RegExp) => path.match(re);
    const expand = list(p.expand).map(String);
    let r: RegExpMatchArray | null;

    if (method === "GET") {
      if ((r = m(/^\/products\/([^/]+)$/))) return this.view(this.must("product", r[1]), expand);
      if (path === "/prices") return this.listPrices(p, expand);
      if ((r = m(/^\/prices\/([^/]+)$/))) return this.view(this.must("price", r[1]), expand);
      if ((r = m(/^\/coupons\/([^/]+)$/))) return this.couponView(this.must("coupon", r[1]), expand);
      if (path === "/billing/meters") return this.page(this.all("billing.meter").filter((x) => !p.status || x.status === p.status), p);
      if (path === "/billing_portal/configurations") {
        const active = bool(p.active);
        return this.page(this.all("billing_portal.configuration").filter((x) => active === null || x.active === active), p);
      }
      if (path === "/webhook_endpoints") return this.page(this.all("webhook_endpoint"), p);
      if ((r = m(/^\/customers\/([^/]+)$/))) return this.view(this.must("customer", r[1]), expand);
      if ((r = m(/^\/customers\/([^/]+)\/payment_methods$/))) {
        const cus = this.must("customer", r[1]);
        const pms = this.all("payment_method")
          .filter((x) => x.customer === cus.id && (!p.type || x.type === p.type))
          .reverse();
        return this.page(pms, p);
      }
      if ((r = m(/^\/subscriptions\/([^/]+)$/))) return this.view(this.must("subscription", r[1]), expand);
      if (path === "/subscriptions") {
        return this.page(
          this.all("subscription")
            .filter((s) => (!p.customer || s.customer === p.customer) && (!p.status || s.status === p.status))
            .reverse(),
          p,
          expand,
        );
      }
      if ((r = m(/^\/checkout\/sessions\/([^/]+)$/))) return this.view(this.must("checkout.session", r[1]), expand);
      if (path === "/invoices") {
        return this.page(
          this.all("invoice")
            .filter((i) => (!p.customer || i.customer === p.customer) && (!p.subscription || i.subscription === p.subscription))
            .reverse(),
          p,
          expand,
        );
      }
      if ((r = m(/^\/invoices\/([^/]+)$/))) return this.view(this.must("invoice", r[1]), expand);
      if ((r = m(/^\/test_helpers\/test_clocks\/([^/]+)$/))) return this.view(this.must("test_helpers.test_clock", r[1]));
    }

    if (method === "POST") {
      if (path === "/products") return this.createProduct(p);
      if ((r = m(/^\/products\/([^/]+)$/))) return this.updateProduct(r[1], p);
      if (path === "/prices") return this.createPrice(p);
      if ((r = m(/^\/prices\/([^/]+)$/))) return this.updatePrice(r[1], p);
      if (path === "/coupons") return this.createCoupon(p);
      if (path === "/billing/meters") return this.createMeter(p);
      if ((r = m(/^\/billing\/meters\/([^/]+)\/(reactivate|deactivate)$/))) {
        const meter = this.must("billing.meter", r[1]);
        meter.status = r[2] === "reactivate" ? "active" : "inactive";
        return this.view(meter);
      }
      if (path === "/billing_portal/configurations") return this.createPortalConfiguration(p);
      if ((r = m(/^\/billing_portal\/configurations\/([^/]+)$/))) return this.updatePortalConfiguration(r[1], p);
      if (path === "/billing_portal/sessions") return this.createPortalSession(p, url);
      if (path === "/webhook_endpoints") return this.createWebhookEndpoint(p);
      if ((r = m(/^\/webhook_endpoints\/([^/]+)$/))) return this.updateWebhookEndpoint(r[1], p);
      if (path === "/customers") return this.createCustomer(p);
      if ((r = m(/^\/customers\/([^/]+)$/))) return this.updateCustomer(r[1], p);
      if ((r = m(/^\/payment_methods\/([^/]+)\/attach$/))) return this.attachPaymentMethod(r[1], p);
      if (path === "/subscriptions") return this.createSubscription(p);
      if ((r = m(/^\/subscriptions\/([^/]+)\/resume$/))) return this.resumeSubscription(r[1], p);
      if ((r = m(/^\/subscriptions\/([^/]+)$/))) return this.updateSubscription(r[1], p);
      if ((r = m(/^\/subscription_items\/([^/]+)$/))) return this.updateSubscriptionItem(r[1], p);
      if (path === "/invoiceitems") return this.createInvoiceItem(p);
      if (path === "/invoices/create_preview") return this.previewInvoice(p);
      if (path === "/checkout/sessions") return this.createCheckoutSession(p, url);
      if ((r = m(/^\/checkout\/sessions\/([^/]+)\/expire$/))) return this.expireCheckoutSession(r[1]);
      if (path === "/test_helpers/test_clocks") return this.createTestClock(p);
      if ((r = m(/^\/test_helpers\/test_clocks\/([^/]+)\/advance$/))) return this.advanceTestClock(r[1], p);
    }

    if (method === "DELETE") {
      if ((r = m(/^\/coupons\/([^/]+)$/))) return this.deleteObject("coupon", r[1]);
      if ((r = m(/^\/webhook_endpoints\/([^/]+)$/))) return this.deleteObject("webhook_endpoint", r[1]);
      if ((r = m(/^\/customers\/([^/]+)$/))) return this.deleteCustomer(r[1]);
      if ((r = m(/^\/subscriptions\/([^/]+)$/))) return this.cancelSubscription(r[1]);
      if ((r = m(/^\/test_helpers\/test_clocks\/([^/]+)$/))) return this.deleteTestClock(r[1]);
    }

    throw new FakeError(404, `Unrecognized request URL (${method}: /v1${path}). The fake Stripe does not implement it.`);
  }

  /* ------------------------- storage ------------------------------ */

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq.toString(36).padStart(6, "0")}${Math.random().toString(36).slice(2, 8)}`;
  }

  private put(obj: Obj): Obj {
    this.objects.set(obj.id, obj);
    return obj;
  }

  private get(kind: string, id: string): Obj | undefined {
    const o = this.objects.get(id);
    return o && o.object === kind && !o.deleted ? o : undefined;
  }

  private must(kind: string, id: string): Obj {
    const o = this.get(kind, id);
    if (!o) throw missing(kind.replace(/^.*\./, "").replace(/_/g, " "), id);
    return o;
  }

  private all(kind: string): Obj[] {
    return [...this.objects.values()].filter((o) => o.object === kind && !o.deleted);
  }

  /** A deep copy with `expand` paths resolved, and private `_` fields dropped. */
  private view(obj: Obj, expand: string[] = []): Obj {
    const out = this.render(obj);
    for (const path of expand) this.expandPath(out, path.split("."));
    return out;
  }

  private render(obj: Obj): Obj {
    const out: Obj = {};
    for (const [k, v] of Object.entries(obj)) if (!k.startsWith("_")) out[k] = clone(v);
    if (obj.object === "subscription") {
      out.items = {
        object: "list",
        has_more: false,
        url: `/v1/subscription_items?subscription=${obj.id}`,
        data: (obj.items.data as Obj[]).map((item) => ({ ...clone(item), price: this.render(this.objects.get(item.price)!) })),
      };
    }
    return out;
  }

  private expandPath(target: Obj, segs: string[]): void {
    if (!target || typeof target !== "object" || segs.length === 0) return;
    const [head, ...rest] = segs;
    const value = target[head];
    if (typeof value === "string") {
      const found = this.objects.get(value);
      if (found && !found.deleted) target[head] = this.render(found);
    }
    const next = target[head];
    if (rest.length && next && typeof next === "object") {
      if (Array.isArray(next)) next.forEach((item) => this.expandPath(item, rest));
      else this.expandPath(next, rest);
    }
  }

  private page(items: Obj[], p: Obj, expand: string[] = []): Obj {
    let rows = items;
    if (p.starting_after) {
      const i = rows.findIndex((x) => x.id === p.starting_after);
      rows = i >= 0 ? rows.slice(i + 1) : [];
    }
    const limit = Math.min(Math.max(num(p.limit) ?? 10, 1), 100);
    const data = rows.slice(0, limit).map((x) => this.render(x));
    const out = { object: "list", data, has_more: rows.length > limit, url: "/v1" };
    for (const path of expand) this.expandPath(out, path.split("."));
    return out;
  }

  private deleteObject(kind: string, id: string): Obj {
    const o = this.must(kind, id);
    o.deleted = true;
    return { id, object: kind, deleted: true };
  }

  /* ------------------------- catalog ------------------------------ */

  private createProduct(p: Obj): Obj {
    if (!p.name) throw invalid("Missing required param: name.", "name", "parameter_missing");
    const id = p.id ? String(p.id) : this.id("prod");
    if (this.objects.has(id)) throw invalid(`Product already exists.`, "id", "resource_already_exists");
    return this.view(
      this.put({
        id,
        object: "product",
        name: String(p.name),
        active: bool(p.active) ?? true,
        metadata: mergeMetadata({}, p.metadata),
        unit_label: p.unit_label ? String(p.unit_label) : null,
        created: this.clock,
        livemode: false,
      }),
    );
  }

  private updateProduct(id: string, p: Obj): Obj {
    const product = this.must("product", id);
    if (p.name !== undefined) product.name = String(p.name);
    if (p.unit_label !== undefined) product.unit_label = p.unit_label === "" ? null : String(p.unit_label);
    if (p.active !== undefined) product.active = bool(p.active);
    if (p.metadata !== undefined) product.metadata = mergeMetadata(product.metadata, p.metadata);
    return this.view(product);
  }

  private createPrice(p: Obj): Obj {
    if (p.currency !== "usd") throw invalid("The fake Stripe only does usd.", "currency");
    const product = this.must("product", String(p.product ?? ""));
    const unit = num(p.unit_amount);
    if (unit === null || !Number.isInteger(unit) || unit < 0) throw invalid("unit_amount must be a whole number of cents.", "unit_amount");
    let recurring: Obj | null = null;
    if (p.recurring) {
      const usage = p.recurring.usage_type ?? "licensed";
      if (usage === "metered") {
        if (!p.recurring.meter) throw invalid("A metered price needs recurring[meter].", "recurring[meter]");
        this.must("billing.meter", String(p.recurring.meter));
      }
      recurring = {
        interval: String(p.recurring.interval),
        interval_count: num(p.recurring.interval_count) ?? 1,
        usage_type: usage,
        meter: p.recurring.meter ? String(p.recurring.meter) : null,
        trial_period_days: null,
      };
    }
    const lookupKey = p.lookup_key ? String(p.lookup_key) : null;
    if (lookupKey) {
      const holder = this.all("price").find((x) => x.lookup_key === lookupKey);
      if (holder) {
        if (bool(p.transfer_lookup_key) !== true) {
          throw invalid(`A price (\`${holder.id}\`) already uses that lookup key.`, "lookup_key", "lookup_key_taken");
        }
        holder.lookup_key = null;
      }
    }
    return this.view(
      this.put({
        id: this.id("price"),
        object: "price",
        active: bool(p.active) ?? true,
        currency: "usd",
        unit_amount: unit,
        unit_amount_decimal: String(unit),
        billing_scheme: p.billing_scheme ?? "per_unit",
        type: recurring ? "recurring" : "one_time",
        recurring,
        product: product.id,
        lookup_key: lookupKey,
        nickname: p.nickname ?? null,
        metadata: mergeMetadata({}, p.metadata),
        created: this.clock,
        livemode: false,
      }),
    );
  }

  private updatePrice(id: string, p: Obj): Obj {
    const price = this.must("price", id);
    if (p.active !== undefined) price.active = bool(p.active);
    if (p.nickname !== undefined) price.nickname = p.nickname || null;
    if (p.metadata !== undefined) price.metadata = mergeMetadata(price.metadata, p.metadata);
    if (p.lookup_key !== undefined) {
      const lookupKey = p.lookup_key ? String(p.lookup_key) : null;
      const holder = lookupKey ? this.all("price").find((x) => x.lookup_key === lookupKey && x.id !== id) : undefined;
      if (holder) {
        if (bool(p.transfer_lookup_key) !== true) throw invalid("That lookup key is taken.", "lookup_key", "lookup_key_taken");
        holder.lookup_key = null;
      }
      price.lookup_key = lookupKey;
    }
    return this.view(price);
  }

  private listPrices(p: Obj, expand: string[]): Obj {
    const keys = list(p.lookup_keys).map(String);
    const active = bool(p.active);
    const rows = this.all("price")
      .filter((x) => (keys.length === 0 || (x.lookup_key && keys.includes(x.lookup_key))) && (active === null || x.active === active))
      .filter((x) => !p.product || x.product === p.product)
      .reverse();
    return this.page(rows, p, expand);
  }

  private createCoupon(p: Obj): Obj {
    const id = p.id ? String(p.id) : this.id("coupon");
    if (this.get("coupon", id)) throw invalid("Coupon already exists.", "id", "resource_already_exists");
    const percent = num(p.percent_off);
    const amount = num(p.amount_off);
    if (percent === null && amount === null) throw invalid("A coupon needs percent_off or amount_off.", "percent_off");
    if (p.applies_to?.products) {
      for (const productId of list(p.applies_to.products)) this.must("product", String(productId));
      this.couponAppliesTo.set(id, { products: list(p.applies_to.products).map(String) });
    } else {
      this.couponAppliesTo.delete(id);
    }
    return this.couponView(
      this.put({
        id,
        object: "coupon",
        name: p.name ?? null,
        percent_off: percent,
        amount_off: amount,
        currency: amount !== null ? String(p.currency ?? "usd") : null,
        duration: p.duration ?? "once",
        valid: true,
        metadata: mergeMetadata({}, p.metadata),
        created: this.clock,
        livemode: false,
        times_redeemed: 0,
      }),
      [],
    );
  }

  /** `applies_to` is only returned when expanded, as at Stripe. */
  private couponView(coupon: Obj, expand: string[]): Obj {
    const out = this.view(coupon);
    if (expand.includes("applies_to")) out.applies_to = clone(this.couponAppliesTo.get(coupon.id) ?? null);
    return out;
  }

  private createMeter(p: Obj): Obj {
    if (!p.event_name || !p.display_name || !p.default_aggregation?.formula) {
      throw invalid("A meter needs display_name, event_name and default_aggregation[formula].", "event_name", "parameter_missing");
    }
    if (this.all("billing.meter").some((x) => x.event_name === p.event_name && x.status === "active")) {
      throw invalid("An active meter already uses that event_name.", "event_name");
    }
    return this.view(
      this.put({
        id: this.id("mtr_test"),
        object: "billing.meter",
        display_name: String(p.display_name),
        event_name: String(p.event_name),
        status: "active",
        default_aggregation: { formula: String(p.default_aggregation.formula) },
        customer_mapping: p.customer_mapping
          ? { type: p.customer_mapping.type ?? "by_id", event_payload_key: String(p.customer_mapping.event_payload_key) }
          : { type: "by_id", event_payload_key: "stripe_customer_id" },
        value_settings: p.value_settings ? { event_payload_key: String(p.value_settings.event_payload_key) } : { event_payload_key: "value" },
        created: this.clock,
        livemode: false,
      }),
    );
  }

  private portalFields(p: Obj, into: Obj): Obj {
    if (p.business_profile !== undefined) into.business_profile = merge(into.business_profile ?? {}, deepBool(p.business_profile));
    if (p.features !== undefined) {
      const features = deepBool(p.features);
      const update = features.subscription_update;
      if (update && update.enabled === true) {
        for (const entry of list(update.products)) {
          this.must("product", String(entry.product));
          for (const priceId of list(entry.prices)) {
            const price = this.must("price", String(priceId));
            if (price.product !== entry.product) throw invalid(`Price ${priceId} is not on product ${entry.product}.`, "features");
          }
        }
      }
      into.features = merge(into.features ?? {}, features);
    }
    if (p.default_return_url !== undefined) into.default_return_url = p.default_return_url || null;
    if (p.metadata !== undefined) into.metadata = mergeMetadata(into.metadata ?? {}, p.metadata);
    if (p.active !== undefined) into.active = bool(p.active);
    return into;
  }

  private createPortalConfiguration(p: Obj): Obj {
    if (!p.features) throw invalid("Missing required param: features.", "features", "parameter_missing");
    const cfg = this.portalFields(p, {
      id: this.id("bpc"),
      object: "billing_portal.configuration",
      active: true,
      is_default: false,
      business_profile: { headline: null, privacy_policy_url: null, terms_of_service_url: null },
      features: {},
      default_return_url: null,
      metadata: {},
      created: this.clock,
      livemode: false,
    });
    return this.view(this.put(cfg));
  }

  private updatePortalConfiguration(id: string, p: Obj): Obj {
    return this.view(this.portalFields(p, this.must("billing_portal.configuration", id)));
  }

  private createWebhookEndpoint(p: Obj): Obj {
    const events = list(p.enabled_events).map(String);
    if (!p.url) throw invalid("Missing required param: url.", "url", "parameter_missing");
    if (events.length === 0) throw invalid("Missing required param: enabled_events.", "enabled_events", "parameter_missing");
    const secret = `whsec_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    const endpoint = this.put({
      id: this.id("we"),
      object: "webhook_endpoint",
      url: String(p.url),
      enabled_events: events,
      api_version: p.api_version ?? null,
      description: p.description ?? null,
      metadata: mergeMetadata({}, p.metadata),
      status: "enabled",
      created: this.clock,
      livemode: false,
    });
    this.webhookSecrets.set(endpoint.id, secret);
    return { ...this.view(endpoint), secret };
  }

  private updateWebhookEndpoint(id: string, p: Obj): Obj {
    const endpoint = this.must("webhook_endpoint", id);
    if (p.url !== undefined) endpoint.url = String(p.url);
    if (p.enabled_events !== undefined) endpoint.enabled_events = list(p.enabled_events).map(String);
    if (p.description !== undefined) endpoint.description = p.description || null;
    if (p.metadata !== undefined) endpoint.metadata = mergeMetadata(endpoint.metadata, p.metadata);
    if (p.disabled !== undefined) endpoint.status = bool(p.disabled) ? "disabled" : "enabled";
    return this.view(endpoint);
  }

  /* ------------------------ customers ----------------------------- */

  private timeFor(customerId: string | null | undefined): number {
    const customer = customerId ? this.objects.get(customerId) : undefined;
    const clock = customer?.test_clock ? this.objects.get(customer.test_clock) : undefined;
    return clock ? clock.frozen_time : this.clock;
  }

  private createCustomer(p: Obj): Obj {
    if (p.test_clock) {
      this.must("test_helpers.test_clock", String(p.test_clock));
      const onClock = this.all("customer").filter((c) => c.test_clock === p.test_clock).length;
      if (onClock >= 3) throw invalid("A test clock can have at most three customers.", "test_clock");
    }
    const customer = this.put({
      id: this.id("cus"),
      object: "customer",
      name: p.name ?? null,
      email: p.email ?? null,
      metadata: mergeMetadata({}, p.metadata),
      livemode: false,
      created: this.clock,
      test_clock: p.test_clock ? String(p.test_clock) : null,
      address: null,
      invoice_settings: { default_payment_method: null },
    });
    if (p.payment_method) this.attachPaymentMethod(String(p.payment_method), { customer: customer.id });
    if (p.invoice_settings?.default_payment_method) {
      this.updateCustomer(customer.id, { invoice_settings: { default_payment_method: p.invoice_settings.default_payment_method } });
    }
    this.emit("customer.created", customer);
    return this.view(customer);
  }

  private updateCustomer(id: string, p: Obj): Obj {
    const customer = this.must("customer", id);
    const previous: Obj = {};
    if (p.name !== undefined) {
      previous.name = customer.name;
      customer.name = p.name || null;
    }
    if (p.email !== undefined) {
      previous.email = customer.email;
      customer.email = p.email || null;
    }
    if (p.metadata !== undefined) {
      previous.metadata = clone(customer.metadata);
      customer.metadata = mergeMetadata(customer.metadata, p.metadata);
    }
    if (p.invoice_settings?.default_payment_method !== undefined) {
      const pmId = String(p.invoice_settings.default_payment_method);
      if (pmId) {
        const pm = this.must("payment_method", pmId);
        if (pm.customer !== customer.id) {
          throw invalid("That PaymentMethod is not attached to this customer.", "invoice_settings[default_payment_method]");
        }
      }
      previous.invoice_settings = { default_payment_method: customer.invoice_settings.default_payment_method };
      customer.invoice_settings = { ...customer.invoice_settings, default_payment_method: pmId || null };
    }
    if (Object.keys(previous).length) this.emit("customer.updated", customer, previous);
    return this.view(customer);
  }

  private deleteCustomer(id: string): Obj {
    const customer = this.must("customer", id);
    for (const sub of this.all("subscription").filter((s) => s.customer === id && s.status !== "canceled")) {
      this.endSubscription(sub);
    }
    customer.deleted = true;
    return { id, object: "customer", deleted: true };
  }

  private attachPaymentMethod(id: string, p: Obj): Obj {
    const customer = this.must("customer", String(p.customer ?? ""));
    let pm = this.get("payment_method", id);
    if (!pm) {
      const card = TEST_CARDS[id];
      if (!card) throw missing("payment_method", id);
      pm = this.newCard(card.brand, card.last4);
    }
    pm.customer = customer.id;
    this.emit("payment_method.attached", pm);
    return this.view(pm);
  }

  private newCard(brand: string, last4: string, customerId: string | null = null): Obj {
    return this.put({
      id: this.id("pm"),
      object: "payment_method",
      type: "card",
      card: { brand, display_brand: brand, last4, exp_month: 12, exp_year: 2034, country: "US", funding: "credit" },
      customer: customerId,
      created: this.clock,
      livemode: false,
    });
  }

  private hasCard(sub: Obj): boolean {
    if (sub.default_payment_method && this.get("payment_method", sub.default_payment_method)) return true;
    const customer = this.objects.get(sub.customer);
    const pmId = customer?.invoice_settings?.default_payment_method;
    return Boolean(pmId && this.get("payment_method", pmId));
  }

  /* ---------------------- subscriptions --------------------------- */

  private newSubscription(input: {
    customerId: string;
    items: Obj[];
    trialEnd: number | null;
    anchor: number | null;
    metadata: Record<string, string>;
    trialSettings: Obj | null;
    billingMode: Obj | null;
    defaultPaymentMethod: string | null;
  }): Obj {
    const now = this.timeFor(input.customerId);
    const items = input.items.map((item, i) => {
      const price = this.must("price", String(item.price ?? ""));
      if (!price.active) throw invalid(`The price ${price.id} is archived.`, `items[${i}][price]`);
      if (price.type !== "recurring") throw invalid(`The price ${price.id} is not recurring.`, `items[${i}][price]`);
      const metered = price.recurring?.usage_type === "metered";
      const quantity = metered ? undefined : num(item.quantity) ?? 1;
      if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 0)) {
        throw invalid("Quantity must be a whole number, 0 or more.", `items[${i}][quantity]`);
      }
      return { id: this.id("si"), object: "subscription_item", price: price.id, quantity, created: now, current_period_start: now, current_period_end: now };
    });
    if (items.length === 0) throw invalid("A subscription needs items.", "items", "parameter_missing");

    const trialEnd = input.trialEnd;
    if (trialEnd !== null && trialEnd <= now) throw invalid("trial_end must be in the future.", "trial_end");
    let anchor = input.anchor;
    if (anchor !== null) {
      if (anchor <= now) throw invalid("billing_cycle_anchor must be in the future.", "billing_cycle_anchor");
      if (trialEnd !== null && anchor < trialEnd) throw invalid("billing_cycle_anchor cannot be before trial_end.", "billing_cycle_anchor");
    } else {
      anchor = trialEnd ?? now;
    }

    const sub = this.put({
      id: this.id("sub"),
      object: "subscription",
      status: trialEnd !== null ? "trialing" : "active",
      livemode: false,
      created: now,
      start_date: now,
      customer: input.customerId,
      metadata: input.metadata,
      trial_start: trialEnd !== null ? now : null,
      trial_end: trialEnd,
      cancel_at: null,
      cancel_at_period_end: false,
      canceled_at: null,
      ended_at: null,
      default_payment_method: input.defaultPaymentMethod,
      billing_cycle_anchor: anchor,
      billing_mode: input.billingMode ?? { type: "classic" },
      trial_settings: input.trialSettings ?? { end_behavior: { missing_payment_method: "create_invoice" } },
      collection_method: "charge_automatically",
      latest_invoice: null,
      test_clock: this.objects.get(input.customerId)?.test_clock ?? null,
      items: { object: "list", data: items },
      _nextBillAt: anchor,
    });
    const periodEnd = trialEnd ?? anchor;
    for (const item of sub.items.data) {
      item.subscription = sub.id;
      item.current_period_start = now;
      item.current_period_end = periodEnd > now ? periodEnd : addMonthsUtc(now, 1);
    }
    if (trialEnd !== null) {
      // Stripe makes a $0 invoice for the start of a free trial.
      this.invoice(sub, now, trialEnd, "subscription_create", { trial: true, includePending: false });
    } else if (anchor <= now) {
      this.invoice(sub, now, addMonthsUtc(now, 1), "subscription_create", {});
      sub._nextBillAt = addMonthsUtc(now, 1);
    }
    this.emit("customer.subscription.created", sub);
    return sub;
  }

  private createSubscription(p: Obj): Obj {
    const customer = this.must("customer", String(p.customer ?? ""));
    if (p.billing_cycle_anchor !== undefined && p.billing_cycle_anchor_config !== undefined) {
      throw invalid("Use billing_cycle_anchor or billing_cycle_anchor_config, not both.", "billing_cycle_anchor");
    }
    const now = this.timeFor(customer.id);
    const trialEndParam = p.trial_end === undefined ? null : num(p.trial_end);
    const explicitAnchor = p.billing_cycle_anchor !== undefined ? num(p.billing_cycle_anchor) : null;
    // As Stripe's sandbox answered (30 Nov 2026): an explicit anchor may be at
    // most one billing period after the subscription starts.
    if (explicitAnchor !== null && explicitAnchor > addMonthsUtc(now, 1)) {
      throw invalid(
        "billing_cycle_anchor cannot be later than one billing period after the subscription starts.",
        "billing_cycle_anchor",
      );
    }
    // Like Stripe: with a trial, the config's first full bill is the first
    // matching moment after the trial ends, not after now.
    const anchor =
      explicitAnchor !== null
        ? explicitAnchor
        : p.billing_cycle_anchor_config
          ? anchorFromConfig(trialEndParam !== null && trialEndParam > now ? trialEndParam : now, p.billing_cycle_anchor_config)
          : null;
    const sub = this.newSubscription({
      customerId: customer.id,
      items: list(p.items),
      trialEnd: p.trial_end === undefined ? null : num(p.trial_end),
      anchor,
      metadata: mergeMetadata({}, p.metadata),
      trialSettings: p.trial_settings ?? null,
      billingMode: p.billing_mode ?? null,
      defaultPaymentMethod: p.default_payment_method ? String(p.default_payment_method) : null,
    });
    return this.view(sub, list(p.expand).map(String));
  }

  private updateSubscription(id: string, p: Obj): Obj {
    const sub = this.must("subscription", id);
    const previous: Obj = {};
    if (p.metadata !== undefined) {
      previous.metadata = clone(sub.metadata);
      sub.metadata = mergeMetadata(sub.metadata, p.metadata);
    }
    if (p.default_payment_method !== undefined) {
      previous.default_payment_method = sub.default_payment_method;
      sub.default_payment_method = p.default_payment_method || null;
    }
    if (p.cancel_at !== undefined) {
      previous.cancel_at = sub.cancel_at;
      sub.cancel_at = p.cancel_at === "" ? null : num(p.cancel_at);
    }
    if (Object.keys(previous).length) this.emit("customer.subscription.updated", sub, previous);
    return this.view(sub, list(p.expand).map(String));
  }

  private updateSubscriptionItem(id: string, p: Obj): Obj {
    const sub = this.all("subscription").find((s) => (s.items.data as Obj[]).some((i) => i.id === id));
    if (!sub) throw missing("subscription_item", id);
    if (sub.status === "canceled") throw invalid("The subscription has ended.", "quantity");
    const item = (sub.items.data as Obj[]).find((i) => i.id === id)!;
    if (p.quantity !== undefined) {
      const quantity = num(p.quantity);
      if (quantity === null || !Number.isInteger(quantity) || quantity < 0) {
        throw invalid("Quantity must be a whole number, 0 or more.", "quantity");
      }
      const before = this.render(sub).items;
      if (quantity !== item.quantity) {
        item.quantity = quantity;
        this.emit("customer.subscription.updated", sub, { items: before });
      }
    }
    return { ...clone(item), price: this.render(this.objects.get(item.price)!) };
  }

  private resumeSubscription(id: string, p: Obj): Obj {
    const sub = this.must("subscription", id);
    if (sub.status !== "paused") throw invalid("Only a paused subscription can be resumed.", undefined, "subscription_not_paused");
    const now = this.timeFor(sub.customer);
    const keep = p.billing_cycle_anchor?.type === "unchanged";
    if (keep) {
      // Nothing is charged for the paused months: the next bill is the next anchor date after now.
      while (sub._nextBillAt <= now) sub._nextBillAt = addMonthsUtc(sub._nextBillAt, 1);
    } else {
      sub.billing_cycle_anchor = now;
      sub._nextBillAt = now;
    }
    sub.status = "active";
    for (const item of sub.items.data) {
      item.current_period_start = now;
      item.current_period_end = sub._nextBillAt;
    }
    this.emit("customer.subscription.resumed", sub);
    this.emit("customer.subscription.updated", sub, { status: "paused" });
    this.runSubscription(sub, now);
    return this.view(sub);
  }

  private cancelSubscription(id: string): Obj {
    const sub = this.must("subscription", id);
    this.endSubscription(sub);
    return this.view(sub);
  }

  private endSubscription(sub: Obj): void {
    if (sub.status === "canceled") return;
    const now = this.timeFor(sub.customer);
    sub.status = "canceled";
    sub.canceled_at = now;
    sub.ended_at = now;
    this.emit("customer.subscription.deleted", sub);
  }

  /** A trial reaching its end: active with a card, otherwise what trial_settings says. */
  private endTrialAt(sub: Obj, at: number): void {
    if (sub.status !== "trialing") return;
    sub.trial_end = Math.min(sub.trial_end, at);
    const behavior = sub.trial_settings?.end_behavior?.missing_payment_method ?? "create_invoice";
    const previous = { status: "trialing" };
    for (const item of sub.items.data) {
      item.current_period_start = sub.trial_end;
      item.current_period_end = Math.max(sub._nextBillAt, sub.trial_end);
    }
    if (this.hasCard(sub) || behavior === "create_invoice") {
      sub.status = "active";
      this.emit("customer.subscription.updated", sub, previous);
    } else if (behavior === "pause") {
      sub.status = "paused";
      this.emit("customer.subscription.paused", sub);
      this.emit("customer.subscription.updated", sub, previous);
    } else {
      this.endSubscription(sub);
    }
  }

  /** Bring one subscription up to `at`: trial end, then a bill on every anchor date passed. */
  private runSubscription(sub: Obj, at: number): void {
    if (sub.status === "trialing" && sub.trial_end <= at) this.endTrialAt(sub, sub.trial_end);
    if (sub.cancel_at && sub.cancel_at <= at && sub.status !== "canceled") {
      this.endSubscription(sub);
      return;
    }
    while ((sub.status === "active" || sub.status === "past_due") && sub._nextBillAt <= at) {
      const start = sub._nextBillAt;
      const end = addMonthsUtc(start, 1);
      for (const item of sub.items.data) {
        item.current_period_start = start;
        item.current_period_end = end;
      }
      sub._nextBillAt = end;
      this.invoice(sub, start, end, "subscription_cycle", {});
    }
  }

  private run(at: number, onClock: string | null): void {
    for (const sub of this.all("subscription")) {
      if (sub.status === "canceled") continue;
      const customer = this.objects.get(sub.customer);
      if ((customer?.test_clock ?? null) !== onClock) continue;
      this.runSubscription(sub, at);
    }
  }

  /* ------------------------- invoices ----------------------------- */

  private discountFor(couponId: string, amount: number): number {
    const coupon = this.get("coupon", couponId);
    if (!coupon) return 0;
    if (coupon.percent_off !== null) return Math.round((amount * coupon.percent_off) / 100);
    return Math.min(amount, coupon.amount_off ?? 0);
  }

  private invoiceLines(sub: Obj, start: number, end: number, opts: { trial?: boolean; includePending?: boolean }): {
    lines: Obj[];
    pending: Obj[];
  } {
    const lines: Obj[] = (sub.items.data as Obj[]).map((item) => {
      const price = this.objects.get(item.price)!;
      const product = this.objects.get(price.product);
      const quantity = item.quantity ?? 0;
      return {
        id: this.id("il"),
        object: "line_item",
        amount: opts.trial ? 0 : (price.unit_amount ?? 0) * quantity,
        currency: "usd",
        quantity,
        description: opts.trial
          ? `Trial period for ${product?.name ?? "the plan"}`
          : `${quantity} ${product?.unit_label ? `${product.unit_label}${quantity === 1 ? "" : "s"}` : "×"} × ${product?.name ?? price.id}`,
        pricing: {
          type: "price_details",
          price_details: { price: price.id, product: price.product },
          unit_amount_decimal: opts.trial ? "0" : String(price.unit_amount ?? 0),
        },
        discount_amounts: [],
        period: { start, end },
      };
    });
    const pending =
      opts.includePending === false
        ? []
        : this.all("invoiceitem").filter(
            (ii) => !ii.invoice && ii.customer === sub.customer && (!ii.subscription || ii.subscription === sub.id),
          );
    for (const ii of pending) {
      lines.push({
        id: this.id("il"),
        object: "line_item",
        amount: ii.amount,
        currency: "usd",
        quantity: ii.quantity,
        description: ii.description,
        pricing: clone(ii.pricing),
        discount_amounts: (ii.discounts as string[]).map((couponId) => ({ amount: this.discountFor(couponId, ii.amount), discount: `di_${couponId}` })),
        period: { start: ii.date, end: ii.date },
      });
    }
    return { lines, pending };
  }

  private invoice(sub: Obj, start: number, end: number, reason: string, opts: { trial?: boolean; includePending?: boolean }): Obj {
    const { lines, pending } = this.invoiceLines(sub, start, end, opts);
    const subtotal = lines.reduce((s, l) => s + l.amount, 0);
    const discounts = lines.reduce((s, l) => s + (l.discount_amounts as Obj[]).reduce((t, d) => t + d.amount, 0), 0);
    const total = Math.max(0, subtotal - discounts);
    const paid = total === 0 || this.hasCard(sub);
    const n = this.all("invoice").length + 1;
    const inv = this.put({
      id: this.id("in"),
      object: "invoice",
      number: `FAKE-${String(n).padStart(4, "0")}`,
      status: paid ? "paid" : "open",
      customer: sub.customer,
      subscription: sub.id,
      billing_reason: reason,
      subtotal,
      total,
      amount_due: total,
      amount_paid: paid ? total : 0,
      amount_remaining: paid ? 0 : total,
      currency: "usd",
      created: start,
      period_start: start,
      period_end: end,
      hosted_invoice_url: `https://invoice.stripe.test/${n}`,
      invoice_pdf: `https://pay.stripe.test/invoice/${n}/pdf`,
      livemode: false,
      lines: { object: "list", data: lines, has_more: false },
    });
    for (const ii of pending) ii.invoice = inv.id;
    sub.latest_invoice = inv.id;
    this.emit("invoice.finalized", inv);
    if (paid) {
      this.emit("invoice.paid", inv);
    } else {
      this.emit("invoice.payment_failed", inv);
      if (sub.status !== "past_due") {
        sub.status = "past_due";
        this.emit("customer.subscription.updated", sub, { status: "active" });
      }
    }
    return inv;
  }

  private createInvoiceItem(p: Obj): Obj {
    const customer = this.must("customer", String(p.customer ?? ""));
    if (p.price) throw invalid("Use pricing[price] (the `price` parameter was removed in 2025-03-31.basil).", "price");
    const price = this.must("price", String(p.pricing?.price ?? ""));
    if (price.type !== "one_time") throw invalid("An invoice item needs a one-time price.", "pricing[price]");
    let subscription: string | null = null;
    if (p.subscription) {
      const sub = this.must("subscription", String(p.subscription));
      if (sub.customer !== customer.id) throw invalid("The subscription belongs to another customer.", "subscription");
      subscription = sub.id;
    }
    const discounts: string[] = [];
    for (const d of list(p.discounts)) {
      const coupon = this.must("coupon", String(d.coupon ?? ""));
      if (!coupon.valid) throw invalid(`Coupon ${coupon.id} is no longer valid.`, "discounts");
      const limited = this.couponAppliesTo.get(coupon.id)?.products as string[] | undefined;
      if (limited && !limited.includes(price.product)) throw invalid(`Coupon ${coupon.id} does not apply to this product.`, "discounts");
      discounts.push(coupon.id);
    }
    const quantity = num(p.quantity) ?? 1;
    const product = this.objects.get(price.product);
    const item = this.put({
      id: this.id("ii"),
      object: "invoiceitem",
      customer: customer.id,
      subscription,
      amount: (price.unit_amount ?? 0) * quantity,
      currency: "usd",
      quantity,
      description: p.description ?? product?.name ?? null,
      pricing: { type: "price_details", price_details: { price: price.id, product: price.product }, unit_amount_decimal: String(price.unit_amount ?? 0) },
      discounts,
      invoice: null,
      date: this.timeFor(customer.id),
      livemode: false,
    });
    this.emit("invoiceitem.created", item);
    return this.view(item);
  }

  private previewInvoice(p: Obj): Obj {
    const sub = this.must("subscription", String(p.subscription ?? ""));
    if (sub.status === "canceled") throw invalid("No upcoming invoice for a canceled subscription.", "subscription", "invoice_upcoming_none");
    const start = sub.status === "trialing" ? Math.max(sub._nextBillAt, sub.trial_end) : sub._nextBillAt;
    const { lines } = this.invoiceLines(sub, start, addMonthsUtc(start, 1), {});
    const subtotal = lines.reduce((s, l) => s + l.amount, 0);
    const discounts = lines.reduce((s, l) => s + (l.discount_amounts as Obj[]).reduce((t, d) => t + d.amount, 0), 0);
    const total = Math.max(0, subtotal - discounts);
    return {
      id: `upcoming_${sub.id}`,
      object: "invoice",
      number: null,
      status: "draft",
      customer: sub.customer,
      subscription: sub.id,
      subtotal,
      total,
      amount_due: total,
      amount_paid: 0,
      created: start,
      period_start: start,
      hosted_invoice_url: null,
      invoice_pdf: null,
      livemode: false,
      lines: { object: "list", data: lines, has_more: false },
    };
  }

  /* ------------------ Checkout and the portal --------------------- */

  private origin(url: URL): string {
    return (this.opts.publicUrl ?? url.origin).replace(/\/$/, "");
  }

  private createCheckoutSession(p: Obj, url: URL): Obj {
    if (Object.keys(p).some((k) => k === PMT)) {
      throw invalid(`${PMT} is no longer accepted by Checkout in ${STRIPE_API_VERSION}.`, PMT);
    }
    if (p.mode !== "subscription") throw invalid("The fake Stripe only does mode=subscription.", "mode");
    if (!p.success_url) throw invalid("Missing required param: success_url.", "success_url", "parameter_missing");
    const customer = p.customer ? this.must("customer", String(p.customer)) : null;
    if (p.customer_update && !customer) throw invalid("customer_update can only be used with customer.", "customer_update");
    if (bool(p.tax_id_collection?.enabled) && customer && p.customer_update?.name !== "auto") {
      throw invalid("tax_id_collection with an existing customer needs customer_update[name]=auto.", "customer_update[name]");
    }
    if (p.subscription_data?.trial_end !== undefined || p.subscription_data?.trial_period_days !== undefined) {
      if (p.subscription_data?.billing_cycle_anchor_config || p.subscription_data?.billing_cycle_anchor) {
        throw invalid("A Checkout trial cannot be combined with a billing cycle anchor.", "subscription_data");
      }
    }
    const items = list(p.line_items);
    if (items.length === 0) throw invalid("Missing required param: line_items.", "line_items", "parameter_missing");
    items.forEach((li, i) => {
      const price = this.must("price", String(li.price ?? ""));
      if (!price.active) throw invalid(`The price ${price.id} is archived.`, `line_items[${i}][price]`);
      const q = num(li.quantity);
      // Assumed (design §3.5): Checkout wants at least 1. `--simulate` asks the real sandbox.
      if (q === null || !Number.isInteger(q) || q < 1) throw invalid("Quantity must be at least 1.", `line_items[${i}][quantity]`);
      if (price.type === "one_time" && p.subscription_data?.proration_behavior === "none") {
        throw invalid("One-time line items cannot be used with proration_behavior=none.", `line_items[${i}]`);
      }
    });
    const now = this.clock;
    const expiresAt = num(p.expires_at) ?? now + DAY;
    if (expiresAt < now + 1800 || expiresAt > now + DAY) {
      throw invalid("expires_at must be between 30 minutes and 24 hours from now.", "expires_at");
    }
    const id = this.id("cs_test");
    const session = this.put({
      id,
      object: "checkout.session",
      url: `${this.origin(url)}/checkout/${id}`,
      status: "open",
      mode: "subscription",
      livemode: false,
      payment_status: "unpaid",
      customer: customer?.id ?? null,
      subscription: null,
      client_reference_id: p.client_reference_id ?? null,
      metadata: mergeMetadata({}, p.metadata),
      success_url: String(p.success_url),
      cancel_url: p.cancel_url ? String(p.cancel_url) : null,
      expires_at: expiresAt,
      created: now,
      custom_text: { submit: p.custom_text?.submit?.message ? { message: String(p.custom_text.submit.message) } : null },
      _lineItems: clone(items),
      _subscriptionData: clone(p.subscription_data ?? {}),
    });
    return this.view(session);
  }

  private expireCheckoutSession(id: string): Obj {
    const session = this.must("checkout.session", id);
    if (session.status !== "open") throw invalid("Only an open Checkout Session can be expired.", undefined, "checkout_session_not_open");
    session.status = "expired";
    this.emit("checkout.session.expired", session);
    return this.view(session);
  }

  private createPortalSession(p: Obj, url: URL): Obj {
    const customer = this.must("customer", String(p.customer ?? ""));
    if (p.configuration) this.must("billing_portal.configuration", String(p.configuration));
    const flow = p.flow_data ?? null;
    if (flow?.type === "subscription_update") {
      const sub = this.must("subscription", String(flow.subscription_update?.subscription ?? ""));
      if (sub.customer !== customer.id) throw invalid("That subscription belongs to another customer.", "flow_data");
    }
    if (flow?.after_completion?.type === "redirect" && !flow.after_completion.redirect?.return_url) {
      throw invalid("after_completion[redirect][return_url] is required.", "flow_data", "parameter_missing");
    }
    const id = this.id("bps");
    return this.view(
      this.put({
        id,
        object: "billing_portal.session",
        url: `${this.origin(url)}/portal/${id}`,
        customer: customer.id,
        configuration: p.configuration ?? null,
        return_url: p.return_url ?? null,
        flow,
        created: this.clock,
        livemode: false,
      }),
    );
  }

  /* ------------------------ test clocks --------------------------- */

  private createTestClock(p: Obj): Obj {
    const frozen = num(p.frozen_time);
    if (frozen === null) throw invalid("Missing required param: frozen_time.", "frozen_time", "parameter_missing");
    return this.view(
      this.put({
        id: this.id("clock"),
        object: "test_helpers.test_clock",
        frozen_time: frozen,
        name: p.name ?? null,
        status: "ready",
        created: this.clock,
        livemode: false,
      }),
    );
  }

  private advanceTestClock(id: string, p: Obj): Obj {
    const clock = this.must("test_helpers.test_clock", id);
    const to = num(p.frozen_time);
    if (to === null || to <= clock.frozen_time) throw invalid("frozen_time must be later than the clock's time.", "frozen_time");
    clock.frozen_time = to;
    this.run(to, clock.id);
    clock.status = "ready";
    return this.view(clock);
  }

  private deleteTestClock(id: string): Obj {
    const clock = this.must("test_helpers.test_clock", id);
    for (const customer of this.all("customer").filter((c) => c.test_clock === id)) {
      for (const sub of this.all("subscription").filter((s) => s.customer === customer.id)) {
        sub.status = "canceled";
        sub.deleted = true;
      }
      customer.deleted = true;
    }
    clock.deleted = true;
    return { id, object: "test_helpers.test_clock", deleted: true };
  }

  /* -------------------------- events ------------------------------ */

  private emit(type: string, obj: Obj, previous?: Obj): void {
    const event = {
      id: this.id("evt"),
      object: "event",
      type,
      livemode: false,
      created: obj.customer ? this.timeFor(typeof obj.customer === "string" ? obj.customer : null) : this.clock,
      api_version: STRIPE_API_VERSION,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      data: { object: this.render(obj), ...(previous ? { previous_attributes: clone(previous) } : {}) },
    } as unknown as VsEvent;
    this.events.push(event);
    this.pending.push(event);
  }

  /**
   * The events not yet taken or delivered, in order; the queue is then cleared.
   * Like Stripe, only the types the Verispend endpoint subscribes to
   * (WEBHOOK_EVENTS) unless `{ all: true }`. Every event ever emitted stays in
   * `events`.
   */
  takeEvents(opts: { all?: boolean } = {}): VsEvent[] {
    const out = this.pending;
    this.pending = [];
    if (opts.all) return out;
    const subscribed = new Set<string>(WEBHOOK_EVENTS);
    return out.filter((e) => subscribed.has(e.type));
  }

  /** A signed POST for the app's webhook route, for in-process delivery: `await POST(fake.webhookRequest(event))`. */
  webhookRequest(event: VsEvent, opts: { url?: string; secret?: string; timestampSec?: number } = {}): Request {
    const body = JSON.stringify(event);
    const signature = signStripePayload(body, opts.secret ?? this.webhookSecret, opts.timestampSec ?? Math.floor(Date.now() / 1000));
    return new Request(opts.url ?? this.opts.webhookUrl ?? "http://localhost/api/webhooks/stripe", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "stripe-signature": signature },
    });
  }

  /** POSTs every pending event, signed, to `webhookUrl` (the local server's job). */
  async deliverPending(fetchImpl: typeof fetch = fetch): Promise<Array<{ type: string; status: number }>> {
    if (!this.opts.webhookUrl) throw new Error("This fake Stripe has no webhookUrl to deliver to.");
    const out: Array<{ type: string; status: number }> = [];
    for (const event of this.takeEvents()) {
      try {
        const res = await fetchImpl(this.webhookRequest(event));
        out.push({ type: event.type, status: res.status });
      } catch {
        out.push({ type: event.type, status: 0 });
      }
    }
    return out;
  }

  /* --------------------------- helpers ---------------------------- */

  /** A stored object as the API would return it (no expansions). */
  object(id: string): Obj | null {
    const o = this.objects.get(id);
    return o && !o.deleted ? this.render(o) : null;
  }

  /** Every stored object of a kind ("customer", "subscription", "invoiceitem", …). */
  list(kind: string): Obj[] {
    return this.all(kind).map((o) => this.render(o));
  }

  /** Requests other than GET: what a dry run must never send. */
  writes(): FakeRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  /**
   * What the setup script makes, straight into memory (no requests recorded):
   * the three plan products and prices, the one-time setup price and the 100%
   * coupon (unless `setupFee: false`), and the portal configuration.
   */
  seedCatalog(opts: { setupFee?: boolean; portal?: boolean; amounts?: Partial<Record<VerispendPlanId, number>> } = {}): {
    priceIds: Record<VerispendPlanId, string>;
    setupFeePriceId: string | null;
    couponId: string | null;
    portalConfigurationId: string | null;
  } {
    for (const product of SETUP_PRODUCTS) {
      if (!this.objects.has(product.id)) {
        this.put({
          id: product.id,
          object: "product",
          name: product.name,
          active: true,
          metadata: { ...product.metadata },
          unit_label: product.unitLabel,
          created: this.clock,
          livemode: false,
        });
      }
    }
    const priceIds = {} as Record<VerispendPlanId, string>;
    let setupFeePriceId: string | null = null;
    for (const def of SETUP_PRICES) {
      if (def.recurring?.usageType === "metered") continue;
      if (def.key === "setupFee" && opts.setupFee === false) continue;
      const amount = (def.key in PLAN_LOOKUP_KEYS ? opts.amounts?.[def.key as VerispendPlanId] : undefined) ?? def.unitAmount;
      const existing = this.all("price").find((x) => x.lookup_key === def.lookupKey);
      if (existing) {
        // Seeding twice keeps the first prices (lookup keys are unique).
        if (def.key === "setupFee") setupFeePriceId = existing.id;
        else if ((VERISPEND_PLAN_IDS as readonly string[]).includes(def.key)) priceIds[def.key as VerispendPlanId] = existing.id;
        continue;
      }
      const price = this.put({
        id: this.id("price"),
        object: "price",
        active: true,
        currency: "usd",
        unit_amount: amount,
        unit_amount_decimal: String(amount),
        billing_scheme: "per_unit",
        type: def.recurring ? "recurring" : "one_time",
        recurring: def.recurring
          ? { interval: "month", interval_count: 1, usage_type: def.recurring.usageType, meter: null, trial_period_days: null }
          : null,
        product: def.productId,
        lookup_key: def.lookupKey,
        nickname: def.label,
        metadata: { ...APP_META },
        created: this.clock,
        livemode: false,
      });
      if (def.key === "setupFee") setupFeePriceId = price.id;
      else if ((VERISPEND_PLAN_IDS as readonly string[]).includes(def.key)) priceIds[def.key as VerispendPlanId] = price.id;
    }
    let couponId: string | null = null;
    if (opts.setupFee !== false && !this.get("coupon", SETUP_WAIVER_COUPON)) {
      this.put({
        id: SETUP_COUPON.id,
        object: "coupon",
        name: SETUP_COUPON.name,
        percent_off: SETUP_COUPON.percentOff,
        amount_off: null,
        currency: null,
        duration: SETUP_COUPON.duration,
        valid: true,
        metadata: { ...APP_META },
        created: this.clock,
        livemode: false,
        times_redeemed: 0,
      });
      this.couponAppliesTo.set(SETUP_COUPON.id, { products: [OTHER_PRODUCT_IDS.setupFee] });
      couponId = SETUP_COUPON.id;
    }
    let portalConfigurationId: string | null = null;
    if (opts.portal !== false) {
      const cfg = this.put({
        id: this.id("bpc"),
        object: "billing_portal.configuration",
        active: true,
        is_default: false,
        business_profile: { headline: SETUP_PORTAL.headline, privacy_policy_url: null, terms_of_service_url: null },
        features: {
          subscription_update: {
            enabled: true,
            default_allowed_updates: ["price"],
            products: VERISPEND_PLAN_IDS.map((id) => ({ product: PLAN_PRODUCT_IDS[id], prices: [priceIds[id]] })),
            proration_behavior: "none",
          },
        },
        default_return_url: null,
        metadata: { ...APP_META },
        created: this.clock,
        livemode: false,
      });
      portalConfigurationId = cfg.id;
    }
    return { priceIds, setupFeePriceId, couponId, portalConfigurationId };
  }

  /** A meter like the setup script's, for tests of the metered price. */
  seedMeter(): string {
    const existing = this.all("billing.meter").find((m) => m.event_name === METER_EVENT_NAME);
    if (existing) return existing.id;
    return this.createMeter({
      display_name: "AI runs",
      event_name: METER_EVENT_NAME,
      default_aggregation: { formula: "sum" },
    }).id;
  }

  /**
   * The customer pays on the Checkout page: a card is saved, the subscription
   * starts with the session's anchor (nothing charged today), and the session
   * completes. Emits payment_method.attached, customer.subscription.created and
   * checkout.session.completed.
   */
  completeCheckout(sessionId: string, opts: { card?: string } = {}): { session: Obj; subscription: Obj } {
    const session = this.must("checkout.session", sessionId);
    if (session.status !== "open") throw new Error(`Checkout session ${sessionId} is ${session.status}, not open.`);
    let customerId: string = session.customer;
    if (!customerId) customerId = this.createCustomer({ email: "fake@example.com" }).id;
    const last4 = opts.card ?? "4242";
    const pm = this.newCard(BRAND_BY_LAST4[last4] ?? "visa", last4, customerId);
    this.emit("payment_method.attached", pm);
    const data = session._subscriptionData as Obj;
    const now = this.timeFor(customerId);
    const anchor =
      data.billing_cycle_anchor_config !== undefined
        ? anchorFromConfig(now, data.billing_cycle_anchor_config)
        : data.billing_cycle_anchor !== undefined
          ? num(data.billing_cycle_anchor)
          : null;
    const sub = this.newSubscription({
      customerId,
      items: (session._lineItems as Obj[]).map((li) => ({ price: li.price, quantity: li.quantity })),
      trialEnd: null,
      anchor,
      metadata: mergeMetadata({}, data.metadata),
      trialSettings: null,
      billingMode: data.billing_mode ?? null,
      defaultPaymentMethod: pm.id,
    });
    session.status = "complete";
    session.customer = customerId;
    session.subscription = sub.id;
    session.payment_status = anchor !== null && anchor > now ? "no_payment_required" : "paid";
    this.emit("checkout.session.completed", session);
    return { session: this.view(session), subscription: this.view(sub) };
  }

  /** What the portal's "add a card" does: a new card, attached and made the invoice default. */
  attachCard(customerId: string, opts: { last4?: string } = {}): Obj {
    const customer = this.must("customer", customerId);
    const last4 = opts.last4 ?? "4242";
    const pm = this.newCard(BRAND_BY_LAST4[last4] ?? "visa", last4, customer.id);
    this.emit("payment_method.attached", pm);
    this.updateCustomer(customer.id, { invoice_settings: { default_payment_method: pm.id } });
    return this.view(pm);
  }

  /** Ends a trial now: paused without a card (with the app's trial settings), active with one. */
  endTrial(subscriptionId: string): Obj {
    const sub = this.must("subscription", subscriptionId);
    if (sub.status !== "trialing") throw new Error(`Subscription ${subscriptionId} is ${sub.status}, not trialing.`);
    this.endTrialAt(sub, this.timeFor(sub.customer));
    return this.view(sub);
  }

  /** Moves the fake's clock forward to `sec`, ending trials and billing whatever falls due. */
  advanceTo(sec: number): void {
    if (sec < this.clock) throw new Error("The fake Stripe's clock only moves forward.");
    this.clock = sec;
    this.run(sec, null);
  }

  /** Jumps to 00:00 UTC on the next 1st (bill day) and bills. Returns the new time. */
  advanceToNextFirst(): number {
    const d = new Date(this.clock * 1000);
    this.advanceTo(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000);
    return this.clock;
  }

  /** The portal page's "add a card": returns where the browser goes next. */
  portalAddCard(portalSessionId: string): string {
    const session = this.must("billing_portal.session", portalSessionId);
    this.attachCard(session.customer);
    return session.flow?.after_completion?.redirect?.return_url ?? session.return_url ?? "/";
  }

  /** A Checkout session's stored fields, for the local server's pages. */
  checkoutPage(sessionId: string): { status: string; successUrl: string; cancelUrl: string | null; lines: Array<{ name: string; quantity: number; unitAmount: number }>; message: string | null } {
    const session = this.must("checkout.session", sessionId);
    return {
      status: session.status,
      successUrl: String(session.success_url).replace("{CHECKOUT_SESSION_ID}", session.id),
      cancelUrl: session.cancel_url,
      lines: (session._lineItems as Obj[]).map((li) => {
        const price = this.objects.get(li.price)!;
        return { name: this.objects.get(price.product)?.name ?? price.id, quantity: Number(li.quantity), unitAmount: price.unit_amount };
      }),
      message: session.custom_text?.submit?.message ?? null,
    };
  }

  /** A portal session's stored fields, for the local server's pages. */
  portalPage(portalSessionId: string): { customer: Obj; returnUrl: string | null; flow: string | null } {
    const session = this.must("billing_portal.session", portalSessionId);
    return {
      customer: this.view(this.must("customer", session.customer), ["invoice_settings.default_payment_method"]),
      returnUrl: session.return_url,
      flow: session.flow?.type ?? null,
    };
  }
}

export function createFakeStripe(opts?: FakeStripeOptions): FakeStripe {
  return new FakeStripe(opts);
}
