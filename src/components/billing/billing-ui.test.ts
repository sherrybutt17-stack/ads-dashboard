import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { BillingStatus, BillingView, CatalogView } from "@/lib/verispend/verispend-shared";

/*
 * The Billing page and the plan step, rendered to HTML, plus the source rules
 * that keep them safe: no card field anywhere, the Settings guards on both
 * pages, and Billing in the sidebar only behind the billing gate — so every
 * agency from before the self-serve plans sees exactly what it saw before.
 */

// PlanPicker navigates with the App Router, which is not mounted under renderToStaticMarkup.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, prefetch: () => {} }),
}));

import { BillingOverview, BillingSkeleton, BillingUnavailable, cardBrandLabel, cardExpiry } from "./BillingOverview";
import { PlanPicker } from "./PlanPicker";

const NOW = "2026-11-30T12:00:00.000Z";
const TRIAL_END = "2026-12-14T12:00:00.000Z";
const savedTz = process.env.TZ;

/*
 * UTC+14 for this file: a date formatted in the machine's own timezone instead
 * of UTC shifts by a day here, and fails, rather than only on a laptop east of
 * London (the same guard as agencies-table.test.ts).
 */
beforeAll(() => {
  process.env.TZ = "Pacific/Kiritimati";
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

function view(over: Partial<BillingView> = {}): BillingView {
  return {
    testMode: false,
    status: "active",
    plan: { id: "growth", name: "Growth", unitAmount: 1200, aiRunsIncluded: 40 },
    clientAccounts: 5,
    monthlyAmount: 6000,
    trialEnd: null,
    nextBillDate: "2026-12-01T00:00:00.000Z",
    nextBillAmount: 6000,
    cancelAt: null,
    card: { brand: "visa", last4: "4242", expMonth: 8, expYear: 2028 },
    setupFeeWaived: null,
    invoices: [],
    billedClients: [
      // 23:30 UTC on the 22nd is already the 23rd at UTC+14.
      { name: "Riverbend Vets", added: "2026-11-22T23:30:00.000Z", billedFrom: "2026-12-01T00:00:00.000Z", monthly: 1200 },
      { name: "Alpha Clinic", added: "2026-10-02T10:00:00.000Z", billedFrom: "2026-11-01T00:00:00.000Z", monthly: 1200 },
    ],
    billedClientsTotal: 5,
    stripeError: false,
    canManage: true,
    ...over,
  };
}

/** A trial with no card yet, days after sign-up. */
const trialing = (over: Partial<BillingView> = {}) =>
  view({ status: "trialing", trialEnd: TRIAL_END, nextBillDate: "2027-01-01T00:00:00.000Z", card: null, ...over });

const overview = (v: BillingView, welcome: "buy" | "trial" | "waiting" | null = null, now = NOW) =>
  renderToStaticMarkup(createElement(BillingOverview, { view: v, agencyName: "Northside Agency", welcome, now }));

/** The words a reader sees, tags removed. */
const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("BillingOverview", () => {
  it("shows an active plan: price, accounts, the plan's AI, next invoice and the card", () => {
    const html = overview(view());
    const t = text(html);
    expect(html).toContain(">Billing</h1>");
    expect(t).toContain("Northside Agency’s plan, payment method and invoices.");
    expect(t).toContain("Your plan: Growth");
    expect(html).toContain('<span class="badge badge-good">Active</span>');
    expect(t).toContain("$60a month · 5 client accounts × $12");
    expect(t).toContain("Every feature in your plan, any number of ad accounts per client, no seat fees");
    // Growth's AI carries no unit: nothing on it is counted.
    expect(t).toContain("AI-written notes, plus a monthly report and a Monday briefComing soon");
    expect(t).not.toContain("AI runs");
    expect(t).not.toContain("in total");
    expect(t).toContain("Next invoiceDec 1 · $60.00");
    expect(t).toContain("Charged toVisa •• 4242");
    expect(t).toContain("•••• •••• •••• 4242");
    expect(t).toContain("Expires 08/28");
    expect(t).toContain(
      "Add a client any time: it’s billed from your next invoice. Removing one stops billing from the following month. Whole months only.",
    );
    expect(t).toContain("Cards are entered on Stripe’s secure page. Verispend keeps only the brand, last 4 digits and expiry.");
    for (const button of ["Manage billing", "Change plan", "Change card"]) expect(t).toContain(button);
    // A healthy plan wears no banner, and nothing test-mode or setup-fee shaped.
    expect(html).not.toContain('role="status"');
    expect(t).not.toContain("Test mode");
    expect(t).not.toContain("Agency setup");
  });

  const STATES: Array<{
    name: string;
    v: BillingView;
    pill: string;
    tone: string;
    banner: string;
    button?: string;
  }> = [
    {
      name: "a trial with no card",
      v: trialing(),
      pill: "Free trial",
      tone: "accent",
      banner: "Free trial · ends Dec 14. No card on file yet: add one so your dashboards don’t pause on Dec 14.",
      button: "Add a card",
    },
    {
      name: "a trial with a card",
      v: trialing({ card: { brand: "mastercard", last4: "4444", expMonth: 1, expYear: 2030 } }),
      pill: "Free trial",
      tone: "accent",
      banner:
        "Free trial · ends Dec 14. Then $12 per client account a month, charged on the 1st. Your first bill is on Jan 1, 2027.",
    },
    {
      name: "an active plan set to end",
      v: view({ cancelAt: "2026-12-31T00:00:00.000Z", nextBillDate: null, nextBillAmount: null }),
      pill: "Ends Dec 31",
      tone: "warn",
      banner: "Your plan ends on Dec 31, 2026. You can keep it from Manage billing before then.",
      button: "Manage billing",
    },
    {
      name: "a failed payment",
      v: view({ status: "past_due" }),
      pill: "Past due",
      tone: "bad",
      banner: "Your last payment didn’t go through. Update your card to keep your dashboards running.",
      button: "Update card",
    },
    {
      name: "an unpaid plan",
      v: view({ status: "unpaid" }),
      pill: "Unpaid",
      tone: "bad",
      banner: "Your last payment didn’t go through. Update your card to keep your dashboards running.",
      button: "Update card",
    },
    {
      name: "a trial that ended without a card",
      v: trialing({ status: "paused" }),
      pill: "Paused",
      tone: "warn",
      banner:
        "Your free trial ended on Dec 14 and your dashboards are paused. Add a card to switch them back on. Nothing is charged until Jan 1, 2027.",
      button: "Add a card",
    },
    {
      name: "an ended plan",
      v: view({ status: "canceled", nextBillDate: null, nextBillAmount: null }),
      pill: "Ended",
      tone: "neutral",
      banner: "Your plan has ended. Choose a plan to switch your dashboards back on.",
      button: "Choose a plan",
    },
    {
      name: "a plan Stripe is still confirming",
      v: view({ status: "incomplete" }),
      pill: "Confirming",
      tone: "warn",
      banner: "Stripe is still confirming your payment details.",
    },
  ];

  for (const s of STATES) {
    it(`says what ${s.name} means, with its pill and its one action`, () => {
      const html = overview(s.v);
      const t = text(html);
      expect(html).toContain(`<span class="badge badge-${s.tone}">${s.pill}</span>`);
      expect(t).toContain(s.banner);
      if (s.button) expect(t).toContain(s.button);
      // One standing banner at a time.
      expect(html.match(/class="mb-5 flex flex-col gap-3 rounded-\[var\(--radius-lg\)\]/g)).toHaveLength(1);
    });
  }

  it("lists the trial's own limits while trialing", () => {
    // No answers promised for the trial while the plans' AI isn't live.
    expect(text(overview(trialing()))).toContain("Free trial: up to 10 client accounts");
    expect(text(overview(trialing()))).not.toContain("answers each");
    expect(text(overview(view()))).not.toContain("Free trial: up to");
  });

  it("sends an ended plan back to the plan page", () => {
    expect(overview(view({ status: "canceled" }))).toMatch(/<a [^>]*href="\/billing\/plan"[^>]*>Choose a plan<\/a>/);
  });

  it("shows no next invoice and no plan change while paused or ended", () => {
    for (const v of [trialing({ status: "paused" }), view({ status: "canceled" })]) {
      const t = text(overview(v));
      expect(t).toContain("Next invoice—");
      expect(t).not.toContain("Change plan");
    }
  });

  it("marks test mode only in test mode", () => {
    const test = overview(view({ testMode: true }));
    expect(test).toContain('<span class="badge badge-warn">Test mode</span>');
    expect(text(test)).toContain("Stripe test mode: no real money moves. Test card 4242 4242 4242 4242.");
    const live = overview(view({ testMode: false }));
    expect(live).not.toContain("Test mode");
    expect(live).not.toContain("4242 4242");
  });

  it("shows the waived setup fee only when Stripe has one", () => {
    const html = overview(view({ setupFeeWaived: { amount: 150000 } }));
    expect(text(html)).toContain("Agency setup $1,500, waived");
    expect(html).toContain('style="color:var(--good-ink)">waived</strong>');
    expect(text(overview(view()))).not.toContain("Agency setup");
  });

  it("says when Stripe could not be reached", () => {
    const msg = "Couldn’t reach Stripe just now, so this shows the last details we saved.";
    expect(text(overview(view({ stripeError: true })))).toContain(msg);
    expect(text(overview(view()))).not.toContain(msg);
  });

  it("offers Stripe's portal only when there is a Stripe customer", () => {
    const t = text(overview(view({ canManage: false, status: "past_due" })));
    for (const button of ["Manage billing", "Change plan", "Change card", "Update card", "Add a card"]) {
      expect(t).not.toContain(button);
    }
    // The banner still says what is wrong.
    expect(t).toContain("Your last payment didn’t go through.");
  });

  it("says plainly when there is no card", () => {
    const t = text(overview(view({ card: null })));
    expect(t).toContain("No card on file.");
    expect(t).toContain("Charged toNo card yet");
    expect(t).toContain("Add a card");
  });

  it("prices zero client accounts honestly", () => {
    const t = text(overview(view({ clientAccounts: 0, monthlyAmount: 0, billedClients: [], billedClientsTotal: 0 })));
    expect(t).toContain("$0a month · no client accounts yet");
    expect(t).toContain("AI-written notes, plus a monthly report and a Monday brief");
    expect(t).not.toContain("in total");
  });

  describe("welcome, once", () => {
    it("after a paid Checkout: started, nothing charged, first bill on the 1st", () => {
      const html = overview(view(), "buy");
      expect(text(html)).toContain(
        "Your Growth plan has started. Nothing was charged today. Your first bill is on Dec 1, 2026, for the client accounts you have then.",
      );
      expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Go to your clients<\/a>/);
      expect(text(overview(view({ clientAccounts: 0 }), "buy"))).toContain("Add your first client");
    });

    it("after starting the trial: when it runs to, and the card to add — and only one banner", () => {
      const t = text(overview(trialing({ clientAccounts: 0, billedClients: [], billedClientsTotal: 0 }), "trial"));
      expect(t).toContain(
        "Your 14-day free trial has started and runs to Dec 14, 2026. Add a card any time so your dashboards don’t pause when it ends.",
      );
      expect(t).toContain("Add a card");
      expect(t).toContain("Add your first client");
      // The standing "no card yet" banner waits for the next visit.
      expect(t).not.toContain("No card on file yet");
    });

    it("does not repeat the trial welcome once the trial is over", () => {
      expect(text(overview(view(), "trial"))).not.toContain("free trial has started");
    });

    it("while Stripe is still confirming: says so, offers Refresh, and shows no plan", () => {
      const pending = view({
        status: "needs_plan",
        plan: null,
        clientAccounts: 0,
        monthlyAmount: null,
        nextBillDate: null,
        nextBillAmount: null,
        card: null,
        billedClients: [],
        billedClientsTotal: 0,
        canManage: false,
      });
      const html = overview(pending, "waiting");
      const t = text(html);
      expect(t).toContain("Stripe is still confirming your details. This page will show your plan in a moment.");
      expect(t).toContain("Refresh");
      expect(t).toContain("No plan yet");
      expect(html).toMatch(/<a [^>]*href="\/billing\/plan"[^>]*>See the plans<\/a>/);
      expect(t).not.toContain("Your plan:");
      expect(t).not.toContain("Billing history");
    });
  });

  describe("billing history", () => {
    it("says when the first invoice comes", () => {
      expect(text(overview(view()))).toContain("No invoices yet. Your first one arrives on Dec 1.");
    });

    it("lists invoices with their status, amount and a link to each", () => {
      const inv = (id: string, status: BillingView["invoices"][number]["status"], pdf: boolean) => ({
        id,
        number: `GG-${id}`,
        date: "2026-12-01T00:30:00.000Z",
        description: "5 client accounts × $12 · agency setup $1,500 waived",
        amount: 6000,
        status,
        pdfUrl: pdf ? `https://pay.stripe.com/invoice/${id}/pdf` : null,
        hostedUrl: `https://invoice.stripe.com/i/${id}`,
      });
      const html = overview(
        view({
          invoices: [inv("1", "paid", true), inv("2", "open", false), inv("3", "uncollectible", true), inv("4", "void", true), inv("5", "draft", true)],
        }),
      );
      const t = text(html);
      expect(t).toContain("All amounts in USD");
      expect(t).toContain("Dec 1, 2026GG-15 client accounts × $12 · agency setup $1,500 waived$60.00Paid");
      for (const [label, tone] of [
        ["Paid", "good"],
        ["Due", "warn"],
        ["Unpaid", "bad"],
        ["Void", "neutral"],
        ["Draft", "neutral"],
      ]) {
        expect(html).toContain(`<span class="badge badge-${tone}">${label}</span>`);
      }
      expect(html).toContain('href="https://pay.stripe.com/invoice/1/pdf" target="_blank" rel="noopener noreferrer"');
      expect(html).toMatch(/href="https:\/\/invoice\.stripe\.com\/i\/2"[^>]*>View<\/a>/);
      expect(t).not.toContain("No invoices yet");
    });
  });

  describe("what you're billed for", () => {
    it("names the newest account when it was added this month, in UTC", () => {
      const html = overview(view());
      const t = text(html);
      expect(t).toContain("5 client accounts on your next invoice, including Riverbend Vets, added Nov 22");
      expect(t).toContain("Riverbend VetsNov 22, 2026Dec 1, 2026$12");
      expect(t).toContain("Alpha ClinicOct 2, 2026Nov 1, 2026$12");
      expect(html).toMatch(/<a [^>]*href="\/"[^>]*>See all 5 in Clients<\/a>/);
      expect(t).toContain("An archived client stops being billed from the month after it’s archived. Its history is kept.");
    });

    it("leaves the newest out when it is older than this month, and the link out when all are shown", () => {
      const t = text(overview(view({ billedClientsTotal: 1, billedClients: view().billedClients.slice(1) })));
      expect(t).toContain("1 client account on your next invoice");
      expect(t).not.toContain("including");
      expect(t).not.toContain("See all");
    });

    it("has an empty state that points at Clients", () => {
      const html = overview(view({ clientAccounts: 0, monthlyAmount: 0, billedClients: [], billedClientsTotal: 0 }));
      const t = text(html);
      expect(t).toContain("No client accounts on your next invoice yet");
      expect(t).toContain("No client accounts yet. Add your first client from Clients.");
      expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Clients<\/a>/);
    });
  });

  it("has a loading shape and an honest failure", () => {
    const skeleton = renderToStaticMarkup(createElement(BillingSkeleton, { agencyName: "Northside Agency", testMode: true }));
    expect(skeleton).toContain(">Billing</h1>");
    expect(skeleton).toContain('<span class="badge badge-warn">Test mode</span>');
    expect(skeleton.match(/class="skeleton [^"]*rounded-\[var\(--radius-xl\)\]"/g)?.length).toBeGreaterThanOrEqual(3);

    const failed = text(renderToStaticMarkup(createElement(BillingUnavailable, { agencyName: "Northside Agency", testMode: false })));
    expect(failed).toContain("Billing details couldn’t be loaded just now.");
    expect(failed).toContain("Refresh");
  });

  it("formats the card the way the card says it", () => {
    expect(cardBrandLabel("visa")).toBe("Visa");
    expect(cardBrandLabel("amex")).toBe("American Express");
    expect(cardBrandLabel("cartes_bancaires")).toBe("Cartes Bancaires");
    expect(cardBrandLabel("some_new_brand")).toBe("Some New Brand");
    expect(cardExpiry({ brand: "visa", last4: "4242", expMonth: 8, expYear: 2028 })).toBe("08/28");
    expect(cardExpiry({ brand: "visa", last4: "4242", expMonth: 12, expYear: 2031 })).toBe("12/31");
  });
});

const CATALOG: CatalogView = {
  plans: [
    { id: "starter", name: "Starter", priceId: "price_s", unitAmount: 700, aiRunsIncluded: 10, maxRunsPerAccount: 30 },
    { id: "growth", name: "Growth", priceId: "price_g", unitAmount: 1200, aiRunsIncluded: 40, maxRunsPerAccount: 120 },
    { id: "scale", name: "Scale", priceId: "price_x", unitAmount: 1800, aiRunsIncluded: 100, maxRunsPerAccount: 300 },
  ],
  setupFeeWaived: null,
  testMode: true,
};

/** The whole `<input …/>` tag for one radio value; React writes `checked` before `value`. */
const radio = (html: string, value: string) => html.match(new RegExp(`<input[^>]*value="${value}"[^>]*/>`))?.[0] ?? "";

const picker = (props: Partial<Parameters<typeof PlanPicker>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(PlanPicker, {
      catalog: CATALOG,
      defaultAccounts: 8,
      trialAvailable: true,
      canceledCheckout: false,
      firstBillDate: "2026-12-01T00:00:00.000Z",
      ...props,
    }),
  );

describe("PlanPicker", () => {
  it("shows Starter, Growth and Scale, priced per client account, with Growth chosen", () => {
    const html = picker();
    const t = text(html);
    const at = (s: string) => t.indexOf(s);
    expect(at("Starter")).toBeGreaterThan(-1);
    expect(at("Starter")).toBeLessThan(at("Growth"));
    expect(at("Growth")).toBeLessThan(at("Scale"));
    for (const price of ["$7/ client account", "$12/ client account", "$18/ client account"]) expect(t).toContain(price);
    for (const line of [
      "AI-written weekly and monthly notes for each client",
      "AI-written notes, plus a monthly report and a Monday brief",
      "Ask about any client: 100 answers per client account a month",
    ]) {
      expect(t).toContain(`${line}Coming soon`);
    }
    expect(t).not.toContain("AI runs");
    expect(t).toContain("CRM and ad platform connections");
    expect(t).toContain("Named account manager and onboarding calls");
    // Built features carry no tag; unbuilt ones do.
    expect(t).not.toContain("CRM and ad platform connectionsComing soon");
    expect(t).toContain("Analytics, search and social connectionsComing soon");
    expect(html.match(/>Popular</g)).toHaveLength(1);

    const tiles = html.split("<button").filter((b) => b.includes("aria-pressed="));
    expect(tiles).toHaveLength(3);
    const pressed = tiles.filter((b) => b.includes('aria-pressed="true"'));
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toContain("Growth");
  });

  it("estimates from the agency's own count: 8 on Growth is $96 a month, with no AI count", () => {
    const html = picker();
    const t = text(html);
    expect(html).toMatch(/<input[^>]*value="8"/);
    expect(html).toMatch(/inputmode="numeric"/i);
    expect(html).toContain('aria-label="Number of client accounts"');
    expect(html).toContain('aria-label="Fewer"');
    expect(html).toContain('aria-label="More"');
    expect(t).toContain("client accounts on Growth");
    // Growth counts nothing, so the estimate is the price alone.
    expect(t).toContain("$96a month");
    expect(t).not.toContain("$96a month ·");
    expect(t).toContain("An estimate. You’re billed for the client accounts you actually have on the 1st of each month.");
  });

  it("says one client account in the singular, and won't go below one", () => {
    const html = picker({ defaultAccounts: 1 });
    expect(text(html)).toContain("client account on Growth");
    expect(html).toMatch(/<button[^>]*aria-label="Fewer"[^>]*disabled=""/);
    expect(picker({ defaultAccounts: 0 })).toMatch(/<input[^>]*value="1"/);
  });

  it("offers the free trial first while it is available", () => {
    const html = picker();
    const t = text(html);
    expect(t).toContain("How do you want to start?");
    expect(t).toContain("Free for 14 days");
    expect(t).toContain(
      "No card needed. Up to 10 client accounts. Add a card before the trial ends so your dashboards don’t pause.",
    );
    expect(radio(html, "trial")).toContain('checked=""');
    expect(radio(html, "buy")).not.toContain("checked");
    expect(t).toContain("Start free trial");
    expect(t).not.toContain("Continue to payment");
  });

  it("says buying charges nothing today, and when the first bill is", () => {
    const t = text(picker());
    expect(t).toContain(
      "Your plan starts today. Nothing is charged today: your first bill is on Dec 1, 2026, for the client accounts you have then.",
    );
    expect(t).not.toContain("setup fee");
  });

  it("mentions the waived setup fee only when Stripe has one", () => {
    expect(text(picker({ catalog: { ...CATALOG, setupFeeWaived: { amount: 150000 } } }))).toContain(
      "The $1,500 agency setup fee is currently waived.",
    );
  });

  it("does not offer a trial that has been used", () => {
    const html = picker({ trialAvailable: false });
    expect(text(html)).not.toContain("Free for 14 days");
    expect(html).not.toContain('value="trial"');
    expect(radio(html, "buy")).toContain('checked=""');
    expect(text(html)).toContain("Continue to payment");
  });

  it("keeps Buy now chosen after a cancelled Checkout", () => {
    const html = picker({ canceledCheckout: true });
    expect(text(html)).toContain("Free for 14 days");
    expect(radio(html, "buy")).toContain('checked=""');
    expect(radio(html, "trial")).not.toContain("checked");
    expect(text(html)).toContain("Continue to payment");
  });

  it("says where the card goes, and what the app keeps", () => {
    expect(text(picker())).toContain(
      "Card details are entered on Stripe’s secure page. Verispend keeps only the card brand, last 4 digits and expiry.",
    );
  });
});

const STATUSES: BillingStatus[] = ["trialing", "active", "past_due", "paused", "canceled", "unpaid", "incomplete"];

describe("the brand", () => {
  /*
   * Inverted on 30 Nov 2026: the product is called Verispend inside the app
   * from now on (`lib/brand.ts`). Billing is the product billing an agency, so
   * it must never present itself as "Growth Guild", the company, or as one of
   * the agencies on it.
   */
  it("never calls the product Growth Guild, in any state", () => {
    const pages = [
      picker(),
      picker({ trialAvailable: false, catalog: { ...CATALOG, setupFeeWaived: { amount: 150000 } } }),
      ...STATUSES.map((status) => overview(view({ status, testMode: true, stripeError: true }))),
      overview(trialing(), "trial"),
      overview(view(), "buy"),
    ];
    for (const html of pages) expect(html).not.toMatch(/growth guild/i);
    // And it does name itself where it speaks for the product.
    expect(text(overview(view()))).toContain("Verispend keeps only");
  });
});

/* ------------------------------------------------------------------ *
 * Source rules
 * ------------------------------------------------------------------ */

const ROOT = process.cwd();
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
/** What runs, not what explains it. */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(p);
  }
  return out;
}

const BILLING_UI = [...walk(join(ROOT, "src", "app", "billing")), ...walk(join(ROOT, "src", "components", "billing"))];

describe("source rules", () => {
  it("finds the billing pages and components", () => {
    const names = BILLING_UI.map((f) => relative(ROOT, f).split("\\").join("/"));
    for (const f of [
      "src/app/billing/page.tsx",
      "src/app/billing/plan/page.tsx",
      "src/components/billing/PlanPicker.tsx",
      "src/components/billing/BillingOverview.tsx",
      "src/components/billing/BillingButtons.tsx",
    ]) {
      expect(names).toContain(f);
    }
  });

  it("🔴 takes no card details: every card is typed on Stripe's own page", () => {
    for (const file of BILLING_UI) {
      const src = strip(readFileSync(file, "utf8"));
      const where = relative(ROOT, file);
      expect(src, where).not.toMatch(/autoComplete\s*=\s*\{?\s*["'`]cc-/i);
      expect(src, where).not.toMatch(/\bcard-?number\b/i);
      expect(src, where).not.toMatch(/["'`](?:cvc|cvv|csc)["'`]/i);
      // The only inputs are the estimate's number field and the trial/buy radios.
      for (const input of src.match(/<input\b[\s\S]*?\/>/g) ?? []) {
        expect(/type="radio"/.test(input) || /inputMode="numeric"/.test(input), `${where}: ${input}`).toBe(true);
        expect(input, where).not.toMatch(/name=["'`](?:card|cc|cvc|exp)/i);
      }
    }
  });

  it("🔴 both pages use the Settings guards, then refuse anything but an agency login", () => {
    for (const page of [["src", "app", "billing", "page.tsx"], ["src", "app", "billing", "plan", "page.tsx"]]) {
      const src = strip(read(...page));
      const where = page.join("/");
      const steps = [
        "const session = await getSessionUser();",
        'if (!isAgencyOperator(session)) redirect("/");',
        'if (!mayRunOwnAgency(session)) redirect("/team");',
        'if (session!.role !== "agency" || !session!.agencyId) redirect("/");',
        "await billingGateForSession(session)",
        'if (gate.kind === "exempt") redirect("/");',
      ];
      let last = -1;
      for (const step of steps) {
        const at = src.indexOf(step);
        expect(at, `${where} is missing, or has out of order: ${step}`).toBeGreaterThan(last);
        last = at;
      }
      expect(src, where).toContain('export const dynamic = "force-dynamic";');
    }
  });

  it("sends each state to its page: no plan → the plan page, a plan → Billing", () => {
    const billing = strip(read("src", "app", "billing", "page.tsx"));
    expect(billing).toContain('if (gate.kind === "needs_plan" && welcome !== "waiting") redirect("/billing/plan");');
    // Only a Stripe Checkout session id from the URL is ever passed on.
    expect(billing).toContain("/^cs_(test|live)_[A-Za-z0-9]+$/");
    const plan = strip(read("src", "app", "billing", "plan", "page.tsx"));
    expect(plan).toContain('if (gate.kind === "ok" || (gate.kind === "blocked" && gate.status === "paused")) redirect("/billing");');
  });

  it("🔴 the sidebar adds Billing only behind the billing gate, and only for agency logins", () => {
    // The sidebar's destinations live in one module, shared by every page that shows it.
    const src = strip(read("src", "lib", "nav-groups.ts"));
    expect(src.match(/href: "\/billing"/g)).toHaveLength(1);
    const helper = src.slice(src.indexOf("async function billingNavItem("));
    expect(helper).toContain("await billingGateForSession(session)");
    expect(helper).toContain('if (gate.kind === "exempt") return null;');
    expect(helper.indexOf('if (gate.kind === "exempt") return null;')).toBeLessThan(helper.indexOf('href: "/billing"'));
    expect(src).toContain('const billingItem = !platform && staff && session?.role === "agency" ? await billingNavItem(session) : null;');
    // In the agency's main group, and nowhere in the platform team's.
    const platformBranch = src.slice(src.indexOf("if (platform) {"), src.indexOf("if (!staff) return"));
    expect(platformBranch).not.toContain("billingItem");
    const agencyBranch = src.slice(src.indexOf("if (!staff) return"));
    expect(agencyBranch).toContain("...(billingItem ? [billingItem] : [])");
    // Both shells take their destinations from it rather than building their own.
    expect(strip(read("src", "components", "AgencyShell.tsx"))).toContain("agencyNavGroups(session)");
    expect(strip(read("src", "components", "ClientSideNav.tsx"))).toContain("agencyNavGroups(session)");
  });

  it("🔴 the home page gates right after the session, and changes nothing for an exempt agency", () => {
    const src = strip(read("src", "app", "page.tsx"));
    const session = src.indexOf("const session = await getSessionUser();");
    const gate = src.indexOf('if (session?.role === "agency") {');
    const next = src.indexOf('if (isSuperadmin(session) && !platformCan(session, "clients.view"))');
    expect(session).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(session);
    expect(next).toBeGreaterThan(gate);
    const block = src.slice(gate, next);
    expect(block).toContain("await billingGateForSession(session)");
    expect(block).toContain('if (gate?.kind === "needs_plan") redirect("/billing/plan");');
    expect(block).toContain('if (gate?.kind === "blocked") redirect("/billing");');
    // Exempt (and "ok") fall straight through: no other branch on the gate.
    expect(block.match(/redirect\(/g)).toHaveLength(2);
  });

  it("browser components import no Verispend module but the shared one", () => {
    for (const file of BILLING_UI) {
      const src = readFileSync(file, "utf8");
      if (!/^\s*"use client";/.test(src)) continue;
      for (const m of src.matchAll(/from\s+["']([^"']+)["']/g)) {
        if (m[1].includes("verispend")) expect(m[1], relative(ROOT, file)).toBe("@/lib/verispend/verispend-shared");
      }
    }
  });
});
