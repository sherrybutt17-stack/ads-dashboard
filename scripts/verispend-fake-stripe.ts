/**
 * A local, in-memory fake Stripe for trying the Verispend billing pages in a
 * browser WITHOUT any Stripe key (design §8.3). Local development only: it
 * listens on 127.0.0.1 and keeps everything in memory.
 *
 * 1. Start it (from this folder):
 *      npx tsx --tsconfig tsconfig.json scripts/verispend-fake-stripe.ts
 *    Options: --port=12111  --webhook-url=http://localhost:3000/api/webhooks/stripe  --no-seed
 *
 * 2. Start the app against a LOCAL database (never ads-dashboard/.env, which is
 *    production) with:
 *      VERISPEND_STRIPE_SECRET_KEY=sk_test_fake
 *      VERISPEND_STRIPE_API_BASE=http://127.0.0.1:12111/v1
 *      VERISPEND_STRIPE_WEBHOOK_SECRET=whsec_fake
 *
 * Pages it serves besides the API (/v1/…):
 *   /                 what is in the fake, with "End trial now" and "Jump to the next 1st"
 *   /checkout/<id>    "Pay with test card 4242" completes the session, sends the
 *                     webhook events, and returns to the app's success_url
 *   /portal/<id>      "Add test card 4242" saves a card and returns to the app
 *
 * Every event is POSTed to --webhook-url, signed with VERISPEND_STRIPE_WEBHOOK_SECRET
 * (default whsec_fake), shortly after the call that caused it — as Stripe does.
 */
import http from "node:http";
import { createFakeStripe } from "../src/lib/verispend/__fake__/fake-stripe";

function arg(name: string): string | null {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "";
}

const port = Number(arg("port") || 12111);
const webhookUrl = arg("webhook-url") || "http://localhost:3000/api/webhooks/stripe";
const webhookSecret = process.env.VERISPEND_STRIPE_WEBHOOK_SECRET?.trim() || "whsec_fake";
const origin = `http://127.0.0.1:${port}`;

const fake = createFakeStripe({ webhookUrl, webhookSecret, publicUrl: origin });
if (arg("no-seed") === null) fake.seedCatalog();

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · fake Stripe</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1a1a2e}
.note{background:#fff4d6;border:1px solid #e8c766;border-radius:8px;padding:8px 12px;font-size:13px}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #635bff;background:#635bff;color:#fff;cursor:pointer}
button.ghost{background:#fff;color:#635bff}table{border-collapse:collapse;width:100%;font-size:13px}
td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}form{display:inline}</style></head>
<body><p class="note">Fake Stripe (local test double). No real money, no real Stripe.</p>${body}</body></html>`;
}

let deliveries: Promise<unknown> = Promise.resolve();
/** Sends what happened to the app, in order, a moment after the response (as Stripe does). */
function deliverSoon() {
  deliveries = deliveries.then(async () => {
    await new Promise((r) => setTimeout(r, 150));
    const sent = await fake.deliverPending();
    for (const s of sent) console.log(`  → webhook ${s.type}: ${s.status === 0 ? "no answer" : `HTTP ${s.status}`}`);
  });
}

function send(res: http.ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

function redirect(res: http.ServerResponse, to: string) {
  res.writeHead(303, { location: to });
  res.end();
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function statePage(): string {
  const subs = fake.list("subscription");
  const rows = subs
    .map((s) => {
      const item = s.items?.data?.[0];
      const actions =
        s.status === "trialing"
          ? `<form method="post" action="/__fake/end-trial/${esc(s.id)}"><button class="ghost">End trial now</button></form>`
          : "";
      return `<tr><td>${esc(s.id)}</td><td>${esc(s.customer)}</td><td>${esc(s.status)}</td><td>${esc(item?.quantity ?? "-")}</td><td>${actions}</td></tr>`;
    })
    .join("");
  const invoices = fake
    .list("invoice")
    .map((i) => `<tr><td>${esc(i.number)}</td><td>${esc(i.customer)}</td><td>${usd(i.total)}</td><td>${esc(i.status)}</td></tr>`)
    .join("");
  return page(
    "State",
    `<h1>Fake Stripe</h1><p>Clock: ${esc(new Date(fake.now() * 1000).toISOString())}</p>
<form method="post" action="/__fake/next-first"><button>Jump to the next 1st (bill day)</button></form>
<h2>Subscriptions</h2><table><tr><th>id</th><th>customer</th><th>status</th><th>accounts</th><th></th></tr>${rows || '<tr><td colspan="5">None yet</td></tr>'}</table>
<h2>Invoices</h2><table><tr><th>number</th><th>customer</th><th>total</th><th>status</th></tr>${invoices || '<tr><td colspan="4">None yet</td></tr>'}</table>`,
  );
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", origin);
    const p = url.pathname;
    let m: RegExpMatchArray | null;

    if (p.startsWith("/v1/")) {
      const body = req.method === "POST" ? await readBody(req) : undefined;
      const headers = new Headers();
      for (const name of ["authorization", "stripe-version", "idempotency-key", "content-type"]) {
        const v = req.headers[name];
        if (typeof v === "string") headers.set(name, v);
      }
      const answer = await fake.handle(new Request(url, { method: req.method, headers, body }));
      res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()));
      res.end(await answer.text());
      console.log(`${req.method} ${p} → ${answer.status}`);
      deliverSoon();
      return;
    }

    if (req.method === "GET" && p === "/") return send(res, 200, statePage());

    if ((m = p.match(/^\/checkout\/([^/]+)$/)) && req.method === "GET") {
      const s = fake.checkoutPage(m[1]);
      const lines = s.lines
        .map((l) => `<tr><td>${esc(l.name)}</td><td>${l.quantity} × ${usd(l.unitAmount)}</td></tr>`)
        .join("");
      const body =
        s.status === "open"
          ? `<form method="post" action="/checkout/${esc(m[1])}/pay"><button>Pay with test card 4242</button></form>
             ${s.cancelUrl ? ` <a href="${esc(s.cancelUrl)}">Cancel</a>` : ""}`
          : `<p>This Checkout session is ${esc(s.status)}.</p>`;
      return send(
        res,
        200,
        page("Checkout", `<h1>Checkout</h1><table>${lines}</table>${s.message ? `<p>${esc(s.message)}</p>` : ""}${body}`),
      );
    }

    if ((m = p.match(/^\/checkout\/([^/]+)\/pay$/)) && req.method === "POST") {
      fake.completeCheckout(m[1], { card: "4242" });
      const s = fake.checkoutPage(m[1]);
      // The app's webhook gets checkout.session.completed before the browser lands back.
      deliverSoon();
      await deliveries;
      return redirect(res, s.successUrl);
    }

    if ((m = p.match(/^\/portal\/([^/]+)$/)) && req.method === "GET") {
      const s = fake.portalPage(m[1]);
      const pm = s.customer.invoice_settings?.default_payment_method;
      const card = pm && typeof pm === "object" ? `${esc(pm.card?.brand)} •••• ${esc(pm.card?.last4)}` : "No card on file";
      return send(
        res,
        200,
        page(
          "Billing portal",
          `<h1>Billing portal</h1><p>${esc(s.customer.name ?? s.customer.id)}</p><p>Card: ${card}</p>
           <form method="post" action="/portal/${esc(m[1])}/card"><button>Add test card 4242</button></form>
           ${s.returnUrl ? ` <a href="${esc(s.returnUrl)}">Back to the app</a>` : ""}`,
        ),
      );
    }

    if ((m = p.match(/^\/portal\/([^/]+)\/card$/)) && req.method === "POST") {
      const back = fake.portalAddCard(m[1]);
      deliverSoon();
      await deliveries;
      return redirect(res, back);
    }

    if ((m = p.match(/^\/__fake\/end-trial\/([^/]+)$/)) && req.method === "POST") {
      fake.endTrial(m[1]);
      deliverSoon();
      return redirect(res, "/");
    }

    if (p === "/__fake/next-first" && req.method === "POST") {
      fake.advanceToNextFirst();
      deliverSoon();
      return redirect(res, "/");
    }

    send(res, 404, page("Not found", "<p>Not found.</p>"));
  } catch (err) {
    send(res, 500, page("Error", `<p>${esc(err instanceof Error ? err.message : String(err))}</p>`));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Fake Stripe on ${origin} (API at ${origin}/v1).`);
  console.log(`Webhook events go to ${webhookUrl}, signed with ${webhookSecret === "whsec_fake" ? "whsec_fake" : "VERISPEND_STRIPE_WEBHOOK_SECRET"}.`);
  console.log("Start the app with VERISPEND_STRIPE_SECRET_KEY=sk_test_fake and");
  console.log(`VERISPEND_STRIPE_API_BASE=${origin}/v1 against a LOCAL database. Stop with Ctrl+C.`);
});
