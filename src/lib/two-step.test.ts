import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import { loginChallenges, users } from "@/db/schema";
import { EmailError, type Outgoing } from "@/lib/reports/email";

/**
 * Two-step sign-in, against a real Postgres.
 *
 * Every rule here is a property of rows: which code is the newest, how many
 * were emailed in a window, how many wrong tries a day holds, which password a
 * code belongs to. None of it is visible to a type checker, and a mocked
 * database would only test the mock — so each cap is driven to its edge on
 * PGlite, with the clock moved by hand (the module writes every time from the
 * app's clock, so `vi.setSystemTime` moves all of it).
 *
 * 🔴 No email is ever sent: the agency sender is replaced below and records
 * what it was handed.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

/** Every code email, as handed to the agency sender. */
const outbox: Array<{ agencyId: string | null | undefined; msg: Outgoing }> = [];
/** Set to make the next sends fail, as a provider refusal or timeout would. */
let sendFailure: Error | null = null;
/** One failure per queued entry, for the next sends only, before `sendFailure`. */
const queuedFailures: Error[] = [];
vi.mock("@/lib/email-domains/deliver", () => ({
  sendForAgency: async (agencyId: string | null | undefined, msg: Outgoing) => {
    const once = queuedFailures.shift();
    if (once) throw once;
    if (sendFailure) throw sendFailure;
    outbox.push({ agencyId, msg });
    return { id: "msg_test", via: "platform", from: null, fellBack: null };
  },
}));

let ts: typeof import("./two-step");

const AGENCY = "aaaaaaaa-0000-4000-8000-00000000000a";
const DANA = "dddddddd-0000-4000-8000-00000000000d";
const OMAR = "eeeeeeee-0000-4000-8000-00000000000e";
const T0 = new Date("2026-11-20T09:00:00Z").getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

/** What the password step hands `startChallenge`. */
type Login = { id: string; email: string; name: string | null; agencyId: string; passwordHash: string };
const dana: Login = { id: DANA, email: "dana@example.com", name: "Dana", agencyId: AGENCY, passwordHash: "scrypt$v1" };
const omar: Login = { id: OMAR, email: "omar.k@example.com", name: null, agencyId: AGENCY, passwordHash: "scrypt$o1" };
const danaRef = { userId: DANA, email: dana.email, agencyId: AGENCY };

let clock = T0;
function at(ms: number) {
  clock = ms;
  vi.setSystemTime(new Date(clock));
}
const advance = (ms: number) => at(clock + ms);

/** The code in the newest email. */
function lastCode(): string {
  const subject = outbox.at(-1)?.msg.subject ?? "";
  const m = /^(\d{6}) is your dashboard sign-in code$/.exec(subject);
  if (!m) throw new Error(`no code email (subject: "${subject}")`);
  return m[1];
}

/** Any 6 digits but the right ones. */
const wrongFor = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

/** Sign in as `who` and expect a code to go out. */
async function sendCode(who: Login = dana) {
  const r = await ts.startChallenge(who, { ip: "203.0.113.5" });
  if (r.status !== "sent") throw new Error(`expected a code to be sent, got ${JSON.stringify(r)}`);
  return { id: r.challengeId, code: lastCode() };
}

function rowsFor(userId: string) {
  return harness.db
    .select()
    .from(loginChallenges)
    .where(eq(loginChallenges.userId, userId))
    .orderBy(asc(loginChallenges.createdAt));
}

/** A row written straight to the table, for histories too long to build by signing in. */
async function seedChallenge(over: {
  userId?: string;
  createdAt: number;
  attempts?: number;
  consumed?: boolean;
  live?: boolean;
  passwordHash?: string;
  code?: string;
}) {
  const id = randomUUID();
  await harness.db.insert(loginChallenges).values({
    id,
    userId: over.userId ?? DANA,
    codeHash: ts.hashCode(id, over.code ?? "123456"),
    createdAt: new Date(over.createdAt),
    startedAt: new Date(over.createdAt),
    expiresAt: new Date(over.live ? over.createdAt + ts.CODE_TTL_MS : over.createdAt),
    attempts: over.attempts ?? 0,
    consumedAt: over.consumed ? new Date(over.createdAt + 1000) : null,
    passwordFp: ts.passwordFingerprint(over.passwordHash ?? dana.passwordHash),
  });
  return id;
}

beforeAll(async () => {
  harness = await createTestDb();
  ts = await import("./two-step");
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  vi.stubEnv("AUTH_SECRET", "two-step-test-secret");
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("REPORT_FROM", "Dashboard <reports@example.com>");
  outbox.length = 0;
  sendFailure = null;
  queuedFailures.length = 0;
  at(T0);
  await harness.db.execute(sql`TRUNCATE login_challenges, users CASCADE`);
  for (const u of [dana, omar]) {
    await harness.db.insert(users).values({
      id: u.id,
      agencyId: u.agencyId,
      email: u.email,
      passwordHash: u.passwordHash,
      role: "agency",
      name: u.name,
      emailVerifiedAt: new Date(T0 - 30 * 24 * HOUR),
    });
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("maskEmail", () => {
  it("keeps the ends of a long name and hides the middle", () => {
    expect(ts.maskEmail("jordan42@example.com")).toBe("jo****42@example.com");
    expect(ts.maskEmail("abcde@x.com")).toBe("ab*de@x.com");
  });

  it("🔴 never shows a short name whole", () => {
    expect(ts.maskEmail("ab@x.com")).toBe("a*@x.com");
    expect(ts.maskEmail("abc@x.com")).toBe("a**@x.com");
    expect(ts.maskEmail("abcd@x.com")).toBe("a***@x.com");
    expect(ts.maskEmail("a@x.com")).toBe("*@x.com");
    for (let n = 1; n <= 12; n++) {
      const local = "abcdefghijkl".slice(0, n);
      expect(ts.maskEmail(`${local}@x.com`).split("@")[0]).not.toBe(local);
    }
  });
});

describe("the code email and what is stored", () => {
  it("goes through the agency's sender, says what it is for, and stores only an HMAC", async () => {
    const r = await ts.startChallenge(dana, { ip: "203.0.113.5" });
    expect(r).toEqual({ status: "sent", challengeId: expect.any(String), sentTo: "d***@example.com" });

    expect(outbox).toHaveLength(1);
    const { agencyId, msg } = outbox[0];
    expect(agencyId).toBe(AGENCY);
    expect(msg.to).toEqual([dana.email]);
    const code = lastCode();
    expect(msg.text).toContain(`Your sign-in code for the dashboard is ${code}.`);
    expect(msg.text).toMatch(/someone has your password: change it now/);
    expect(msg.html).toContain(code);
    expect(msg.html).toMatch(/change it now/);

    const [row] = await rowsFor(DANA);
    expect(row.id).toBe(r.status === "sent" && r.challengeId);
    expect(row.codeHash).not.toContain(code);
    expect(row.codeHash).toBe(ts.hashCode(row.id, code));
    expect(row.passwordFp).toBe(ts.passwordFingerprint(dana.passwordHash));
    expect(row.passwordFp).not.toContain(dana.passwordHash);
    expect(row.startedAt.getTime()).toBe(T0);
    expect(row.createdAt.getTime()).toBe(T0);
    expect(row.expiresAt.getTime()).toBe(T0 + ts.CODE_TTL_MS);
    expect(row.ip).toBe("203.0.113.5");
  });

  it("escapes the person's name in the HTML", async () => {
    await ts.startChallenge({ ...dana, name: "<b>Dana</b>" });
    expect(outbox[0].msg.html).toContain("Hi &lt;b&gt;Dana&lt;/b&gt;,");
  });
});

describe("checking a code", () => {
  it("signs in once with the right code, and records the first two-step", async () => {
    const { id, code } = await sendCode();
    const ok = await ts.verifyChallenge(id, ` ${code.slice(0, 3)} ${code.slice(3)} `);
    expect(ok.status).toBe("ok");
    expect(ok.status === "ok" && ok.user.id).toBe(DANA);

    const [u] = await harness.db.select().from(users).where(eq(users.id, DANA));
    expect(u.twoStepAt?.getTime()).toBe(T0);

    expect(await ts.verifyChallenge(id, code)).toMatchObject({ status: "dead", account: danaRef });
  });

  it("allows five tries per code, and says how many are left", async () => {
    const { id, code } = await sendCode();
    const bad = wrongFor(code);
    expect(await ts.verifyChallenge(id, bad)).toEqual({
      status: "wrong",
      error: "That code isn't right. 4 tries left.",
      restart: false,
      account: danaRef,
    });
    await ts.verifyChallenge(id, bad);
    await ts.verifyChallenge(id, bad);
    expect(await ts.verifyChallenge(id, bad)).toMatchObject({ error: "That code isn't right. 1 try left." });
    expect(await ts.verifyChallenge(id, bad)).toMatchObject({ status: "wrong", restart: true });
    // The right code is no good once the tries are gone.
    expect((await ts.verifyChallenge(id, code)).status).toBe("dead");
  });

  it("dies after ten minutes", async () => {
    const { id, code } = await sendCode();
    advance(ts.CODE_TTL_MS);
    expect((await ts.verifyChallenge(id, code)).status).toBe("dead");
  });

  it("refuses a malformed code without looking anything up, and an unknown sign-in", async () => {
    const { id } = await sendCode();
    expect(await ts.verifyChallenge(id, "12345")).toEqual({ status: "invalid", error: "Enter the 6-digit code from the email." });
    expect(await ts.verifyChallenge("not-a-uuid", "123456")).toMatchObject({ status: "dead", account: null });
    expect(await ts.verifyChallenge(randomUUID(), "123456")).toMatchObject({ status: "dead", account: null });
    const [row] = await rowsFor(DANA);
    expect(row.attempts).toBe(0);
  });

  it("is dead for a disabled login", async () => {
    const { id, code } = await sendCode();
    await harness.db.update(users).set({ status: "disabled" }).where(eq(users.id, DANA));
    expect(await ts.verifyChallenge(id, code)).toMatchObject({ status: "dead", account: danaRef });
  });

  it("🔴 dies when the password changes — a code already sent cannot be used or resent", async () => {
    const { id, code } = await sendCode();
    await harness.db.update(users).set({ passwordHash: "scrypt$v2" }).where(eq(users.id, DANA));
    expect(await ts.verifyChallenge(id, code)).toMatchObject({ status: "dead", account: danaRef });
    advance(ts.RESEND_COOLDOWN_MS);
    expect(await ts.resendChallenge(id, null)).toMatchObject({ status: "dead", account: danaRef });
    expect(outbox).toHaveLength(1);
  });
});

describe("a new code", () => {
  it("kills the earlier one once it has been sent", async () => {
    const first = await sendCode();
    advance(MIN);
    const second = await sendCode();
    expect((await ts.verifyChallenge(first.id, first.code)).status).toBe("dead");
    expect((await ts.verifyChallenge(second.id, second.code)).status).toBe("ok");
  });

  it("🔴 that could not be emailed leaves the earlier one working, and is not kept", async () => {
    const first = await sendCode();
    advance(MIN);
    sendFailure = new Error("provider timed out");
    expect(await ts.startChallenge(dana)).toEqual({ status: "unsent", reason: "email_failed" });

    // The unsent code is gone, so it can never be used; the sent one stays.
    const rows = await rowsFor(DANA);
    expect(rows.map((r) => r.id)).toEqual([first.id]);
    expect((await ts.verifyChallenge(first.id, first.code)).status).toBe("ok");
  });

  it("🔴 codes that could not be emailed don't count toward the caps", async () => {
    // More failed sign-ins than either cap allows (5 in 15 minutes, 20 a day).
    sendFailure = new Error("Email provider returned 503");
    for (let i = 0; i < 25; i++) {
      expect(await ts.startChallenge(dana)).toEqual({ status: "unsent", reason: "email_failed" });
      advance(1000);
    }
    expect(await rowsFor(DANA)).toHaveLength(0);
    sendFailure = null;
    expect((await ts.startChallenge(dana)).status).toBe("sent");
  });
});

describe("a busy email provider", () => {
  /** Resend's per-second limit, as it answers it. */
  const busy = () =>
    new EmailError("Too many requests. Please limit the number of requests per second.", 429, false, 429, "rate_limit_exceeded");

  it("is tried once more after a 429, and the code goes out", async () => {
    queuedFailures.push(busy());
    const r = await ts.startChallenge(dana);
    expect(r.status).toBe("sent");
    expect(outbox).toHaveLength(1);
  });

  it("🔴 after a second 429 says 'busy' — never 'unsent', which would sign the person in", async () => {
    queuedFailures.push(busy(), busy());
    expect(await ts.startChallenge(dana)).toEqual({
      status: "busy",
      reason: "email_busy",
      error: "We couldn't email your sign-in code just now. Try again in a minute.",
      retryAfterMs: 60_000,
    });
    expect(outbox).toHaveLength(0);
    // The code that was never sent can never be used either.
    const rows = await rowsFor(DANA);
    expect(rows.at(-1)!.expiresAt.getTime()).toBeLessThanOrEqual(clock);
  });

  it("a refusal that isn't a 429 is not retried, and counts as unsent", async () => {
    queuedFailures.push(new EmailError("Invalid recipient", 422, false, 422));
    expect(await ts.startChallenge(dana)).toEqual({ status: "unsent", reason: "email_failed" });
    // A retry would have succeeded and put a message in the outbox.
    expect(outbox).toHaveLength(0);
  });

  describe("🔴 a used-up sending quota", () => {
    const daily = () =>
      new EmailError("You have exceeded your daily email sending quota.", 429, false, 429, "daily_quota_exceeded");
    const monthly = () =>
      new EmailError("You have exceeded your monthly email sending quota.", 429, false, 429, "monthly_quota_exceeded");
    const QUOTA = {
      status: "busy",
      reason: "email_quota",
      error: "We can't email sign-in codes right now. Try again later, or ask your admin.",
      retryAfterMs: 60 * 60_000,
    };

    it("never signs anyone in — it can be burnt on purpose — and says so honestly", async () => {
      queuedFailures.push(daily(), daily());
      expect(await ts.startChallenge(dana)).toEqual(QUOTA);
      queuedFailures.push(monthly(), monthly());
      expect(await ts.startChallenge(dana)).toEqual(QUOTA);
      expect(outbox).toHaveLength(0);
    });

    it("is tried once more, so a throttled agency sender that fell back onto it gets another go", async () => {
      queuedFailures.push(daily());
      expect((await ts.startChallenge(dana)).status).toBe("sent");
      expect(outbox).toHaveLength(1);
    });

    it("doesn't use up the caps, however long it lasts", async () => {
      for (let i = 0; i < 25; i++) {
        queuedFailures.push(daily(), daily());
        expect(await ts.startChallenge(dana)).toEqual(QUOTA);
        advance(1000);
      }
      expect(await rowsFor(DANA)).toHaveLength(0);
      expect((await ts.startChallenge(dana)).status).toBe("sent");
    });

    it("goes by the provider's error name when there is one, and by the message when there isn't", async () => {
      // Named a quota, worded otherwise.
      queuedFailures.push(
        new EmailError("Limit reached.", 429, false, 429, "daily_quota_exceeded"),
        new EmailError("Limit reached.", 429, false, 429, "daily_quota_exceeded"),
      );
      expect(await ts.startChallenge(dana)).toEqual(QUOTA);
      // Named a per-second limit, whatever the wording.
      queuedFailures.push(
        new EmailError("Too many requests against your quota.", 429, false, 429, "rate_limit_exceeded"),
        new EmailError("Too many requests against your quota.", 429, false, 429, "rate_limit_exceeded"),
      );
      expect(await ts.startChallenge(dana)).toMatchObject({ status: "busy", reason: "email_busy" });
      advance(MIN);
      // No name: the message decides.
      const unnamed = () => new EmailError("You have exceeded your monthly email sending quota.", 429, false, 429);
      queuedFailures.push(unnamed(), unnamed());
      expect(await ts.startChallenge(dana)).toEqual(QUOTA);
      queuedFailures.push(new EmailError("Too many requests", 429, false, 429), new EmailError("Too many requests", 429, false, 429));
      expect(await ts.startChallenge(dana)).toMatchObject({ status: "busy", reason: "email_busy" });
    });

    it("on 'Send a new code' says email_quota, and the last code still works", async () => {
      const first = await sendCode();
      advance(31_000);
      queuedFailures.push(daily(), daily());
      expect(await ts.resendChallenge(first.id, null)).toEqual({
        status: "unsent",
        reason: "email_quota",
        error: "We couldn't send a new code. The last code we sent still works.",
        account: danaRef,
      });
      expect((await ts.verifyChallenge(first.id, first.code)).status).toBe("ok");
    });
  });
});

describe("sending a new code", () => {
  it("waits 30 seconds, then replaces the code, keeping the sign-in's start and password", async () => {
    const first = await sendCode();
    advance(10_000);
    expect(await ts.resendChallenge(first.id, null)).toEqual({
      status: "wait",
      error: "Wait 20 seconds before asking for another code.",
      retryAfterMs: 20_000,
      account: danaRef,
    });

    advance(21_000);
    const again = await ts.resendChallenge(first.id, "198.51.100.7");
    expect(again).toMatchObject({ status: "sent", sentTo: "d***@example.com", account: danaRef });
    const second = { id: again.status === "sent" ? again.challengeId : "", code: lastCode() };
    expect(second.code).not.toBe(first.code);

    const rows = await rowsFor(DANA);
    expect(rows).toHaveLength(2);
    expect(rows[1].id).toBe(second.id);
    expect(rows[1].startedAt.getTime()).toBe(T0);
    expect(rows[1].passwordFp).toBe(rows[0].passwordFp);
    expect(rows[1].ip).toBe("198.51.100.7");

    expect((await ts.verifyChallenge(first.id, first.code)).status).toBe("dead");
    expect((await ts.verifyChallenge(second.id, second.code)).status).toBe("ok");
  });

  it("🔴 a failed resend says the last code still works — and it does", async () => {
    const first = await sendCode();
    advance(31_000);
    sendFailure = new Error("Email provider returned 503");
    expect(await ts.resendChallenge(first.id, null)).toEqual({
      status: "unsent",
      reason: "email_failed",
      error: "We couldn't send a new code. The last code we sent still works.",
      account: danaRef,
    });
    expect((await ts.verifyChallenge(first.id, first.code)).status).toBe("ok");
  });

  it("🔴 measures the wait from the newest code, not from the one asked about", async () => {
    const first = await sendCode();
    advance(31_000);
    sendFailure = new Error("Email provider returned 503");
    expect((await ts.resendChallenge(first.id, null)).status).toBe("unsent");
    sendFailure = null;

    // The code asked about is 41 seconds old; the newest attempt is 10.
    advance(10_000);
    expect(await ts.resendChallenge(first.id, null)).toMatchObject({ status: "wait", retryAfterMs: 20_000 });

    advance(20_000);
    expect((await ts.resendChallenge(first.id, null)).status).toBe("sent");
  });

  it("only resends the account's newest code", async () => {
    const first = await sendCode();
    advance(MIN);
    const second = await sendCode();
    advance(ts.RESEND_COOLDOWN_MS);
    expect(await ts.resendChallenge(first.id, null)).toMatchObject({ status: "dead", account: danaRef });
    expect((await ts.resendChallenge(second.id, null)).status).toBe("sent");
  });

  it("refuses a code that was used or has run out", async () => {
    const used = await sendCode();
    await ts.verifyChallenge(used.id, used.code);
    advance(ts.RESEND_COOLDOWN_MS);
    expect((await ts.resendChallenge(used.id, null)).status).toBe("dead");

    advance(MIN);
    const stale = await sendCode();
    advance(ts.CODE_TTL_MS);
    expect((await ts.resendChallenge(stale.id, null)).status).toBe("dead");
    expect(await ts.resendChallenge("not-a-uuid", null)).toMatchObject({ status: "dead", account: null });
  });

  it("🔴 never keeps one sign-in alive past 30 minutes", async () => {
    let current = await sendCode();
    // Each resend lands while the last code still works.
    for (const step of [9, 18, 27]) {
      at(T0 + step * MIN);
      const r = await ts.resendChallenge(current.id, null);
      if (r.status !== "sent") throw new Error(`resend at ${step} min: ${JSON.stringify(r)}`);
      current = { id: r.challengeId, code: lastCode() };
    }
    at(T0 + 31 * MIN);
    expect(await ts.resendChallenge(current.id, null)).toEqual({
      status: "dead",
      error: "This sign-in is more than 30 minutes old. Start again.",
      account: danaRef,
    });
    // The code itself is still good until it expires; only the chain is over.
    expect((await ts.verifyChallenge(current.id, current.code)).status).toBe("ok");
  });
});

describe("🔴 code emails per account", () => {
  it("five in 15 minutes; then the newest code is reused, and with none live the wait is given", async () => {
    let last = { id: "", code: "" };
    for (let i = 0; i < 5; i++) {
      at(T0 + i * MIN);
      last = await sendCode();
    }
    expect(outbox).toHaveLength(5);

    at(T0 + 5 * MIN);
    expect(await ts.startChallenge(dana)).toEqual({ status: "reused", challengeId: last.id, sentTo: "d***@example.com" });
    expect(outbox).toHaveLength(5);
    expect((await ts.verifyChallenge(last.id, last.code)).status).toBe("ok");

    at(T0 + 6 * MIN);
    expect(await ts.startChallenge(dana)).toEqual({
      status: "limited",
      reason: "too_many_codes",
      error: "We've sent too many sign-in codes. Try again in 9 minutes.",
      retryAfterMs: 9 * MIN,
    });

    // The first of the five leaves the window.
    at(T0 + 15 * MIN);
    await sendCode();
    expect(outbox).toHaveLength(6);
  });

  it("counts resends too, and tells a resend to use the code it has", async () => {
    let current = await sendCode();
    for (let i = 1; i < 5; i++) {
      at(T0 + i * MIN);
      const r = await ts.resendChallenge(current.id, null);
      if (r.status !== "sent") throw new Error(JSON.stringify(r));
      current = { id: r.challengeId, code: lastCode() };
    }
    at(T0 + 5 * MIN);
    expect(await ts.resendChallenge(current.id, null)).toEqual({
      status: "limited",
      reason: "too_many_codes",
      error: "We've sent too many sign-in codes. Use the newest one, or ask for another in 10 minutes.",
      retryAfterMs: 10 * MIN,
      account: danaRef,
    });
    expect(outbox).toHaveLength(5);
  });

  it("twenty in a day", async () => {
    for (let h = 20; h >= 1; h--) await seedChallenge({ createdAt: T0 - h * HOUR });
    expect(await ts.startChallenge(dana)).toEqual({
      status: "limited",
      reason: "too_many_codes",
      error: "We've sent too many sign-in codes. Try again in 240 minutes.",
      retryAfterMs: 4 * HOUR,
    });
    // Someone else's cap is their own.
    await sendCode(omar);
    expect(outbox.map((o) => o.msg.to[0])).toEqual([omar.email]);
  });
});

describe("🔴 wrong codes per account", () => {
  it("twenty a day across new codes — the twentieth says so — then no more codes", async () => {
    for (let round = 0; round < 4; round++) {
      at(T0 + round * MIN);
      const { id, code } = await sendCode();
      for (let t = 0; t < 4; t++) expect((await ts.verifyChallenge(id, wrongFor(code))).status).toBe("wrong");
      const fifth = await ts.verifyChallenge(id, wrongFor(code));
      if (round < 3) expect(fifth).toMatchObject({ status: "wrong", restart: true, error: "Too many wrong codes. Sign in again for a new one." });
      else expect(fifth).toMatchObject({ status: "wrong", restart: true, error: expect.stringMatching(/Forgot your password\?/) });
    }

    at(T0 + 5 * MIN);
    expect(await ts.startChallenge(dana)).toEqual({
      status: "limited",
      reason: "too_many_wrong",
      error: "Too many wrong codes today. Reset your password with “Forgot your password?”, or try again tomorrow.",
      retryAfterMs: null,
    });
    expect(outbox).toHaveLength(4);
  });

  it("refuses even the right code once over — it is never checked", async () => {
    for (let i = 0; i < 4; i++) await seedChallenge({ createdAt: T0 - (i + 1) * HOUR, attempts: 5 });
    const live = await seedChallenge({ createdAt: T0 - 1000, live: true, code: "424242" });
    expect(await ts.verifyChallenge(live, "424242")).toMatchObject({ status: "limited", account: danaRef });
    const row = (await rowsFor(DANA)).find((r) => r.id === live)!;
    expect(row.attempts).toBe(0);
    expect(row.consumedAt).toBeNull();
    advance(ts.RESEND_COOLDOWN_MS);
    expect(await ts.resendChallenge(live, null)).toMatchObject({ status: "limited", reason: "too_many_wrong" });
  });

  it("clears with a new password", async () => {
    for (let i = 0; i < 4; i++) await seedChallenge({ createdAt: T0 - (i + 1) * HOUR, attempts: 5 });
    expect((await ts.startChallenge(dana)).status).toBe("limited");

    await harness.db.update(users).set({ passwordHash: "scrypt$v2" }).where(eq(users.id, DANA));
    const { id, code } = await sendCode({ ...dana, passwordHash: "scrypt$v2" });
    expect((await ts.verifyChallenge(id, code)).status).toBe("ok");
  });

  it("counts a used code's last try as right, and nothing older than a day", async () => {
    // 4 used codes × (5 tries − the right one) = 16, and 20 more from yesterday.
    for (let i = 0; i < 4; i++) await seedChallenge({ createdAt: T0 - (i + 1) * HOUR, attempts: 5, consumed: true });
    for (let i = 0; i < 4; i++) await seedChallenge({ createdAt: T0 - 25 * HOUR - i * MIN, attempts: 5 });
    const { id, code } = await sendCode();
    expect(await ts.verifyChallenge(id, wrongFor(code))).toMatchObject({ error: "That code isn't right. 3 tries left." });
  });
});

describe("old rows", () => {
  it("go when the account gets a new code — only that account's, only past two days", async () => {
    await seedChallenge({ createdAt: T0 - 3 * 24 * HOUR });
    await seedChallenge({ createdAt: T0 - ts.KEEP_MS - 1 });
    const kept = await seedChallenge({ createdAt: T0 - 47 * HOUR });
    const othersOld = await seedChallenge({ userId: OMAR, createdAt: T0 - 3 * 24 * HOUR, passwordHash: omar.passwordHash });

    const { id } = await sendCode();
    expect((await rowsFor(DANA)).map((r) => r.id)).toEqual([kept, id]);
    expect((await rowsFor(OMAR)).map((r) => r.id)).toEqual([othersOld]);
  });
});

describe("when no email can be sent", () => {
  it("prints the code in development, and it works", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await ts.startChallenge(dana);
    expect(r.status).toBe("sent");
    expect(outbox).toHaveLength(0);
    const printed = /sign-in code for dana@example\.com: (\d{6})/.exec(String(log.mock.calls.at(-1)?.[0]))?.[1];
    expect(printed).toMatch(/^\d{6}$/);
    expect((await ts.verifyChallenge(r.status === "sent" ? r.challengeId : "", printed!)).status).toBe("ok");
  });

  it("issues nothing in production — and a resend says the last code still works", async () => {
    const first = await sendCode();
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("NODE_ENV", "production");
    advance(MIN);
    expect(await ts.startChallenge(dana)).toEqual({ status: "unsent", reason: "email_not_configured" });
    expect(await ts.resendChallenge(first.id, null)).toMatchObject({
      status: "unsent",
      reason: "email_not_configured",
      error: "We couldn't send a new code. The last code we sent still works.",
    });
    expect(await rowsFor(DANA)).toHaveLength(1);
  });

  it("🔴 never stands in for a cap: over one, the answer is the cap", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("NODE_ENV", "production");
    for (let i = 0; i < 4; i++) await seedChallenge({ createdAt: T0 - (i + 1) * MIN, attempts: 5 });
    expect((await ts.startChallenge(dana)).status).toBe("limited");

    await harness.db.execute(sql`TRUNCATE login_challenges`);
    for (let i = 0; i < 5; i++) await seedChallenge({ createdAt: T0 - (i + 1) * MIN });
    expect(await ts.startChallenge(dana)).toMatchObject({ status: "limited", reason: "too_many_codes" });
  });
});
