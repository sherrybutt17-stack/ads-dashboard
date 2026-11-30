/**
 * Can a client-role user reach another client's data? (§37/§39, P0)
 *
 * Creates a throwaway client-role account granted ONE client, drives real HTTP
 * against the running app, and deletes the account afterwards. Nothing is
 * asserted from the session payload — every check is a live response code.
 *
 * Signing in takes two steps: the password, then the 6-digit code emailed to
 * the account. The probe's address can't receive mail, so give the code as
 * QA_CODE, or type it when asked — a dev server without email prints it in
 * its console ("[two-step] sign-in code for ...").
 */
import { createInterface } from "node:readline/promises";
import { neon } from "@neondatabase/serverless";
import { hashPassword } from "../src/lib/crypto";

const BASE = process.env.QA_BASE ?? "http://localhost:3001";
const sql = neon(process.env.DATABASE_URL!);

let pass = 0, fail = 0;
const check = (label: string, ok: boolean, detail: string) => {
  if (ok) { pass++; console.log(`  ✅ ${label} — ${detail}`); }
  else { fail++; console.log(`  ❌ ${label} — ${detail}`); }
};

const cookieOf = (res: Response) =>
  (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

/** The emailed sign-in code: QA_CODE if set, otherwise asked for on the terminal. */
async function signInCode(sentTo: string): Promise<string> {
  const given = process.env.QA_CODE?.trim();
  if (given) return given;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`  sign-in code sent to ${sentTo} (the dev server prints it): `)).trim();
  } finally {
    rl.close();
  }
}

/**
 * Password, then the emailed code. A deployment that could not email the code
 * signs in on the password alone, so a cookie from step one is accepted too.
 */
async function signIn(email: string, password: string): Promise<{ cookie: string; detail: string }> {
  const step1 = await fetch(`${BASE}/api/auth`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body1 = await step1.json().catch(() => null) as { twoStep?: boolean; challengeId?: string; sentTo?: string; error?: string } | null;
  const direct = cookieOf(step1);
  if (step1.status === 200 && direct) return { cookie: direct, detail: "HTTP 200, no code (email could not be sent)" };
  if (step1.status !== 200 || !body1?.twoStep || !body1.challengeId) {
    return { cookie: "", detail: `password step: HTTP ${step1.status}${body1?.error ? ` — ${body1.error}` : ""}` };
  }

  const step2 = await fetch(`${BASE}/api/auth/code`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ challengeId: body1.challengeId, code: await signInCode(body1.sentTo ?? email) }),
  });
  const body2 = await step2.json().catch(() => null) as { error?: string } | null;
  const cookie = step2.status === 200 ? cookieOf(step2) : "";
  return { cookie, detail: `code step: HTTP ${step2.status}${body2?.error ? ` — ${body2.error}` : ""}` };
}

async function main() {
  const email = `qa-isolation-${Date.now()}@example.invalid`;
  const password = "QaProbe!" + Math.random().toString(36).slice(2, 10) + "A1";
  const [granted] = (await sql`SELECT id, slug, agency_id FROM clients WHERE slug='testing' LIMIT 1`) as any[];
  const [forbidden] = (await sql`SELECT id, slug FROM clients WHERE slug='gg-ads' LIMIT 1`) as any[];
  if (!granted || !forbidden) throw new Error("need both 'testing' and 'gg-ads'");

  const hash = hashPassword(password);
  const [user] = (await sql`
    INSERT INTO users (email, password_hash, role, name, status, agency_id, email_verified_at)
    VALUES (${email}, ${hash}, 'client', 'QA Isolation Probe', 'active', ${granted.agency_id}, now())
    RETURNING id`) as any[];
  await sql`INSERT INTO user_clients (user_id, client_id) VALUES (${user.id}, ${granted.id})`;
  console.log(`client-role user granted ONLY '${granted.slug}'; probing against '${forbidden.slug}'\n`);

  try {
    const { cookie, detail } = await signIn(email, password);
    check("login as client-role user", Boolean(cookie), detail);
    if (!cookie) {
      // Without a session every refusal below would pass for the wrong reason.
      console.log("\n  not signed in, so nothing else was checked");
      process.exitCode = 1;
      return; // the probe account is still deleted, below
    }

    const get = async (p: string) => {
      const r = await fetch(`${BASE}${p}`, { headers: { cookie }, redirect: "manual" });
      return r.status;
    };

    console.log("\n  — their OWN client (must work) —");
    // 🔴 200 only: a 307 is the redirect to the login page, i.e. NOT signed in.
    const own = await get(`/c/${granted.slug}`);
    check("own dashboard page", own === 200, `HTTP ${own}`);
    const logo = await get(`/api/c/${granted.slug}/branding/logo`);
    check("own branding asset", logo !== 403 && logo !== 401, `HTTP ${logo}`);

    console.log("\n  — ANOTHER client (must be refused) —");
    for (const p of [
      `/c/${forbidden.slug}`,
      `/api/c/${forbidden.slug}/branding`,
      `/api/c/${forbidden.slug}/branding/logo`,
      `/api/c/${forbidden.slug}/export`,
      `/api/c/${forbidden.slug}/layout`,
      `/api/c/${forbidden.slug}/creative/123/thumb`,
    ]) {
      const s = await get(p);
      check(p, s !== 200, `HTTP ${s}${s === 200 ? "  ← LEAK" : ""}`);
    }

    console.log("\n  — agency-only surfaces (must be refused) —");
    for (const p of ["/api/clients", `/api/clients/${forbidden.id}`, `/api/clients/${forbidden.id}/health`,
                     `/api/clients/${granted.id}/health`, "/api/users", "/api/agency/settings", "/users", "/settings"]) {
      const s = await get(p);
      check(p, s !== 200, `HTTP ${s}${s === 200 ? "  ← LEAK" : ""}`);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
  } finally {
    await sql`DELETE FROM user_clients WHERE user_id=${user.id}`;
    await sql`DELETE FROM users WHERE id=${user.id}`;
    const [left] = (await sql`SELECT COUNT(*)::int n FROM users`) as any[];
    console.log(`\ncleanup: probe account deleted; ${left.n} users remain (was 0)`);
  }
  if (fail) process.exitCode = 1;
}
main();
