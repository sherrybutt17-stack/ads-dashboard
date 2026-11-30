import "server-only";
import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { loginChallenges, users, type User } from "@/db/schema";
import { EmailError, emailConfig } from "@/lib/reports/email";
import { sendForAgency } from "@/lib/email-domains/deliver";

/**
 * Two-step sign-in by emailed code, for every personal email + password login.
 * (The shared password is not one: several people use it, and a code would go
 * to one inbox — see `/api/auth`.)
 *
 * The password is the first factor; a 6-digit code sent to the account's
 * address is the second. No session exists until both are proved — the login
 * route hands back a challenge id instead of a cookie.
 *
 * 🔴 What makes a 6-digit code safe enough:
 *   - only an HMAC of it is stored, keyed by the server secret and bound to
 *     the challenge id, so a database read gives nothing usable;
 *   - 5 tries per code, counted with a conditional UPDATE so parallel guesses
 *     cannot each see "attempts < 5";
 *   - 10 minutes, then dead; single use, claimed with a conditional UPDATE so
 *     two simultaneous correct submissions cannot both get a session;
 *   - a new code kills every earlier one for that login — once it has been
 *     sent, so a failed email never takes away the code the person has;
 *   - 🔴 at most 20 wrong codes per account per day. Without it every new code
 *     brought 5 fresh tries, so a code could be guessed without end. Counted
 *     only against the CURRENT password, so a reset clears it;
 *   - 🔴 at most 5 code emails per account in 15 minutes and 20 a day. They
 *     leave through the same account as client reports and password resets,
 *     so a flood would block those — and everyone's sign-in;
 *   - every code is tied to a fingerprint of the password hash it was proved
 *     with: changing the password kills every code sent before, including one
 *     an attacker is using;
 *   - a resend never outlives the sign-in it belongs to (30 minutes);
 *   - the code route is rate-limited per IP on top.
 *
 * Every count comes from `login_challenges` itself (index user_id,
 * created_at), under a per-account advisory lock, so parallel requests cannot
 * each see room under a cap. All times are the app's clock, written explicitly,
 * so every comparison here reads one clock.
 */

export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
export const RESEND_COOLDOWN_MS = 30 * 1000;
/** How long one sign-in may be kept alive by "Send a new code". */
export const SIGN_IN_WINDOW_MS = 30 * 60 * 1000;
/**
 * Code emails per account, first sends and resends alike. A sign-in code that
 * couldn't be sent because email is broken doesn't count (`discardIssued`).
 */
export const EMAIL_LIMITS = [
  { max: 5, windowMs: 15 * 60 * 1000 },
  { max: 20, windowMs: 24 * 60 * 60 * 1000 },
] as const;
/** Wrong codes per account in a day, against its current password. */
export const MAX_WRONG_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows older than this are deleted whenever the account gets a new code. */
export const KEEP_MS = 2 * DAY_MS;
const SEND_TIMEOUT_MS = 10_000;

function secret(): string {
  const s = process.env.AUTH_SECRET || process.env.ENCRYPTION_KEY || "";
  if (!s) throw new Error("AUTH_SECRET is not set; sign-in codes cannot be issued.");
  return s;
}

export function hashCode(challengeId: string, code: string): string {
  return createHmac("sha256", secret()).update(`${challengeId}:${code}`).digest("base64url");
}

/**
 * A keyed fingerprint of a password hash. Same secret as `hashCode`; the prefix
 * keeps the two inputs from ever meaning the same thing (a code's input starts
 * with a challenge uuid).
 */
export function passwordFingerprint(passwordHash: string): string {
  return createHmac("sha256", secret()).update(`password-fp:${passwordHash}`).digest("base64url");
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * "jo****42@example.com" — enough to recognise, not enough to harvest. A short
 * name keeps only its first letter ("ab" → "a*"), so it is never shown whole.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  const local = at < 0 ? email : email.slice(0, at);
  const domain = at < 0 ? "" : `@${email.slice(at + 1)}`;
  if (local.length <= 1) return `*${domain}`;
  if (local.length <= 4) return `${local[0]}${"*".repeat(local.length - 1)}${domain}`;
  return `${local.slice(0, 2)}${"*".repeat(Math.max(1, local.length - 4))}${local.slice(-2)}${domain}`;
}

/** Who a result is about — what the routes put in the audit log. */
export interface AccountRef {
  userId: string;
  email: string;
  agencyId: string;
}

export type CapReason = "too_many_codes" | "too_many_wrong";
export type SendFailure = "email_failed" | "email_not_configured";
/** Why the provider took no mail, for a reason that can be caused on purpose. */
export type BusyReason = "email_busy" | "email_quota";
/** Why a resend went unsent: as above, or the provider took no mail. */
export type ResendFailure = SendFailure | BusyReason;

export type StartResult =
  | { status: "sent"; challengeId: string; sentTo: string }
  /** Over the email cap, but the newest code already sent still works. */
  | { status: "reused"; challengeId: string; sentTo: string }
  | { status: "limited"; reason: CapReason; error: string; retryAfterMs: number | null }
  /** No code could be emailed because email is broken. The password route signs the person in anyway. */
  | { status: "unsent"; reason: SendFailure }
  /**
   * 🔴 The provider took no mail (HTTP 429, twice): it said "slow down"
   * (`email_busy`), or its sending quota is used up (`email_quota`). NOT a
   * reason to sign anyone in: both can be caused on purpose, so a password
   * holder could otherwise choose to skip the code.
   */
  | { status: "busy"; reason: BusyReason; error: string; retryAfterMs: number };

export type VerifyResult =
  | { status: "ok"; user: User }
  /** A code was checked and was wrong. */
  | { status: "wrong"; error: string; restart: boolean; account: AccountRef }
  /** Nothing was checked: no such sign-in, or its code can no longer be used. */
  | { status: "dead"; error: string; account: AccountRef | null }
  /** Refused before checking: the account is over its wrong-code cap. */
  | { status: "limited"; error: string; account: AccountRef }
  /** Not a 6-digit code. */
  | { status: "invalid"; error: string };

export type ResendResult =
  | { status: "sent"; challengeId: string; sentTo: string; account: AccountRef }
  | { status: "dead"; error: string; account: AccountRef | null }
  | { status: "wait"; error: string; retryAfterMs: number; account: AccountRef }
  | { status: "limited"; reason: CapReason; error: string; retryAfterMs: number | null; account: AccountRef }
  /** The new code could not be emailed; the one already sent still works. */
  | { status: "unsent"; reason: ResendFailure; error: string; account: AccountRef };

const MSG = {
  expired: "This sign-in has expired. Start again.",
  codeDead: "This code has expired or had too many wrong tries. Sign in again for a new one.",
  used: "This code was already used. Sign in again.",
  replaced: "A newer code was sent, or this one has expired. Start again.",
  tooOld: "This sign-in is more than 30 minutes old. Start again.",
  tooManyWrong:
    "Too many wrong codes today. Reset your password with “Forgot your password?”, or try again tomorrow.",
  resendFailed: "We couldn't send a new code. The last code we sent still works.",
  busy: "We couldn't email your sign-in code just now. Try again in a minute.",
  quota: "We can't email sign-in codes right now. Try again later, or ask your admin.",
  badFormat: "Enter the 6-digit code from the email.",
} as const;

function tooManyCodes(waitMs: number, haveCode: boolean): string {
  const mins = Math.max(1, Math.ceil(waitMs / 60_000));
  const when = `${mins} minute${mins === 1 ? "" : "s"}`;
  return haveCode
    ? `We've sent too many sign-in codes. Use the newest one, or ask for another in ${when}.`
    : `We've sent too many sign-in codes. Try again in ${when}.`;
}

/* ------------------------------------------------------------------ *
 * The account's recent codes, and the caps read from them
 * ------------------------------------------------------------------ */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface RecentChallenge {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  attempts: number;
  startedAt: Date;
  passwordFp: string | null;
}

/** One account's sign-ins and resends wait for each other; nobody else's do. */
async function lockAccount(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`login-code:${userId}`}, 0))`);
}

/** The account's codes from the last day, newest first. */
function recentChallenges(tx: Tx, userId: string, now: Date): Promise<RecentChallenge[]> {
  return tx
    .select({
      id: loginChallenges.id,
      createdAt: loginChallenges.createdAt,
      expiresAt: loginChallenges.expiresAt,
      consumedAt: loginChallenges.consumedAt,
      attempts: loginChallenges.attempts,
      startedAt: loginChallenges.startedAt,
      passwordFp: loginChallenges.passwordFp,
    })
    .from(loginChallenges)
    .where(and(eq(loginChallenges.userId, userId), gt(loginChallenges.createdAt, new Date(now.getTime() - DAY_MS))))
    .orderBy(desc(loginChallenges.createdAt), desc(loginChallenges.id));
}

/**
 * Wrong codes in the last day, against this password only. `attempts` is
 * counted before the compare, so a used code's last attempt was the right one.
 */
function wrongCodes(recent: RecentChallenge[], fp: string): number {
  return recent
    .filter((r) => r.passwordFp === fp)
    .reduce((n, r) => n + (r.consumedAt ? Math.max(0, r.attempts - 1) : r.attempts), 0);
}

/** How long until another code may be emailed: 0 if one may go now. */
function emailWaitMs(recent: RecentChallenge[], now: Date): number {
  let wait = 0;
  for (const { max, windowMs } of EMAIL_LIMITS) {
    const inWindow = recent.filter((r) => r.createdAt.getTime() > now.getTime() - windowMs);
    // Room again once the max-th newest leaves the window.
    if (inWindow.length >= max) {
      wait = Math.max(wait, inWindow[max - 1].createdAt.getTime() + windowMs - now.getTime());
    }
  }
  return wait;
}

/** The newest code that can still be used: unused, in date, tries left, this password. */
function newestLive(recent: RecentChallenge[], fp: string, now: Date): RecentChallenge | null {
  return (
    recent.find(
      (r) =>
        !r.consumedAt &&
        r.expiresAt.getTime() > now.getTime() &&
        r.attempts < MAX_ATTEMPTS &&
        r.passwordFp === fp,
    ) ?? null
  );
}

function refOf(user: Pick<User, "id" | "email" | "agencyId">): AccountRef {
  return { userId: user.id, email: user.email, agencyId: user.agencyId };
}

/* ------------------------------------------------------------------ *
 * Issuing, sending, retiring
 * ------------------------------------------------------------------ */

interface Issued {
  id: string;
  code: string;
  createdAt: Date;
}

/**
 * A new code row, inside the caller's locked transaction. Also deletes the
 * account's rows older than two days, so the table holds days, not history.
 */
async function issue(
  tx: Tx,
  input: {
    userId: string;
    startedAt: Date;
    passwordFp: string;
    ip: string | null;
    now: Date;
    newest: RecentChallenge | undefined;
  },
): Promise<Issued> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const id = randomUUID();
  // Strictly after the account's newest row, so "newest" is never a tie and
  // retiring "everything before this one" cannot catch a code issued with it.
  const createdAt = new Date(Math.max(input.now.getTime(), (input.newest?.createdAt.getTime() ?? 0) + 1));
  await tx.insert(loginChallenges).values({
    id,
    userId: input.userId,
    codeHash: hashCode(id, code),
    expiresAt: new Date(createdAt.getTime() + CODE_TTL_MS),
    ip: input.ip,
    createdAt,
    startedAt: input.startedAt,
    passwordFp: input.passwordFp,
  });
  await tx
    .delete(loginChallenges)
    .where(
      and(
        eq(loginChallenges.userId, input.userId),
        lt(loginChallenges.createdAt, new Date(input.now.getTime() - KEEP_MS)),
      ),
    );
  return { id, code, createdAt };
}

type MailMode = "send" | "console" | "off";

/** Email set up: send. Not set up: print the code in development, nothing in production. */
function mailMode(): MailMode {
  if (emailConfig()) return "send";
  return process.env.NODE_ENV === "production" ? "off" : "console";
}

/**
 * "sent" once the code is on its way. When the provider refuses with a 429
 * twice: "quota" if its sending quota is used up (`quotaUsedUp`), otherwise
 * "busy" (it only asked us to slow down). "failed" for anything else — no
 * email set up, a refused key or sender, a provider outage, a network failure
 * or a timeout. Never throws.
 */
type SendOutcome = "sent" | "busy" | "quota" | "failed";

/**
 * The provider's sending quota is used up: Resend's `daily_quota_exceeded` or
 * `monthly_quota_exceeded`, both HTTP 429 like its per-second limit
 * (`rate_limit_exceeded`), but lasting until midnight UTC or the next month.
 *
 * 🔴 Still never a reason to sign anyone in. A quota can be burnt on purpose
 * — sign-ups and password resets send mail to any address — so treating it as
 * "email is broken" would let a password holder switch the code off. It gets
 * its own honest message instead of "try again in a minute". The name decides
 * when the provider gives one; otherwise the message.
 */
function quotaUsedUp(err: EmailError): boolean {
  return err.providerCode ? /quota/i.test(err.providerCode) : /quota/i.test(err.message);
}

function is429(err: unknown): err is EmailError {
  return err instanceof EmailError && err.providerStatus === 429;
}
async function emailCode(
  user: Pick<User, "email" | "name" | "agencyId">,
  code: string,
  mode: MailMode,
): Promise<SendOutcome> {
  if (mode === "console") {
    // Local development without email: print it, never in production.
    console.log(`[two-step] sign-in code for ${user.email}: ${code}`);
    return "sent";
  }
  const minutes = Math.round(CODE_TTL_MS / 60_000);
  try {
    /*
     * Through the agency's sender, like resets and invites: its verified domain
     * when it has one, otherwise "<Agency> via ..." on ours (`sendForAgency`).
     */
    const message = {
      to: [user.email],
      subject: `${code} is your dashboard sign-in code`,
      text: [
        `Hi${user.name ? ` ${user.name}` : ""},`,
        "",
        `Your sign-in code for the dashboard is ${code}.`,
        "",
        `It works once and expires in ${minutes} minutes.`,
        "If you didn't just try to sign in, someone has your password: change it now and tell your admin.",
      ].join("\n"),
      html: `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;color:#111;line-height:1.5">
<p>Hi${user.name ? ` ${escapeHtml(user.name)}` : ""},</p>
<p>Your sign-in code for the dashboard is</p>
<p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:8px 0 16px">${code}</p>
<p style="color:#555">It works once and expires in ${minutes} minutes.</p>
<p style="color:#555">If you didn't just try to sign in, someone has your password: change it now and tell your admin.</p>
</div>`,
    };
    const send = () => sendForAgency(user.agencyId, message, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    try {
      await send();
    } catch (err) {
      /*
       * One retry when the provider says "slow down" (HTTP 429: nothing was
       * sent). A burst of report emails can hit the provider's per-second
       * limit, and without this a sign-in at that moment would be turned away
       * for no real reason. A quota answer is retried too: for an agency with
       * its own domain, a throttled agency send falls back to our sender, and
       * the retry tries the agency's again (`sendForAgency`).
       */
      if (!is429(err)) throw err;
      await new Promise((r) => setTimeout(r, 1100));
      await send();
    }
    return "sent";
  } catch (err) {
    console.error("[two-step] code email failed:", err);
    if (is429(err)) return quotaUsedUp(err) ? "quota" : "busy";
    return "failed";
  }
}

/**
 * 🔴 After a successful send only: every older live code for the account
 * stops working. Done after, never before, so a failed email cannot kill the
 * code the person already has. Rows issued after this one are left alone.
 */
async function retireEarlier(userId: string, issued: Issued): Promise<void> {
  const now = new Date();
  try {
    await db
      .update(loginChallenges)
      .set({ expiresAt: now })
      .where(
        and(
          eq(loginChallenges.userId, userId),
          lt(loginChallenges.createdAt, issued.createdAt),
          isNull(loginChallenges.consumedAt),
          gt(loginChallenges.expiresAt, now),
        ),
      );
  } catch (err) {
    // The new code is out and works; the older ones simply run out on their own.
    console.error("[two-step] could not retire earlier codes:", err);
  }
}

/** A code whose email failed never works, even if the email turns up later. */
async function expireIssued(id: string): Promise<void> {
  try {
    await db.update(loginChallenges).set({ expiresAt: new Date() }).where(eq(loginChallenges.id, id));
  } catch (err) {
    console.error("[two-step] could not expire an unsent code:", err);
  }
}

/**
 * A sign-in code that couldn't be sent because email is broken, or because
 * the sending quota is used up: removed, not just expired. Nothing will ever
 * ask for this code.
 *
 * 🔴 Kept, it would count toward the email caps, and a login used a few times
 * during an outage would be told "too many sign-in codes" — no way in at all —
 * although no code was ever sent. A "busy" row is kept (expired) instead, so
 * pressing Sign in again and again while the provider throttles still meets
 * the caps.
 */
async function discardIssued(id: string): Promise<void> {
  try {
    await db.delete(loginChallenges).where(eq(loginChallenges.id, id));
  } catch (err) {
    console.error("[two-step] could not remove an unsent code:", err);
    await expireIssued(id);
  }
}

/* ------------------------------------------------------------------ *
 * The three steps
 * ------------------------------------------------------------------ */

/**
 * Issue and email a code for a login whose password was just proved.
 *
 * 🔴 The caps are checked first, so being over one never reaches the
 * "email is down" path below — only a code that could not be SENT does.
 */
export async function startChallenge(
  user: Pick<User, "id" | "email" | "name" | "agencyId" | "passwordHash">,
  opts: { ip?: string | null } = {},
): Promise<StartResult> {
  const now = new Date();
  const fp = passwordFingerprint(user.passwordHash);
  const mode = mailMode();

  const step = await db.transaction(async (tx): Promise<StartResult | { status: "issued"; issued: Issued }> => {
    await lockAccount(tx, user.id);
    const recent = await recentChallenges(tx, user.id, now);
    if (wrongCodes(recent, fp) >= MAX_WRONG_PER_DAY) {
      return { status: "limited", reason: "too_many_wrong", error: MSG.tooManyWrong, retryAfterMs: null };
    }
    const wait = emailWaitMs(recent, now);
    if (wait > 0) {
      // Over the cap, but a code already on its way still works: use that one.
      const live = newestLive(recent, fp, now);
      if (live) return { status: "reused", challengeId: live.id, sentTo: maskEmail(user.email) };
      return { status: "limited", reason: "too_many_codes", error: tooManyCodes(wait, false), retryAfterMs: wait };
    }
    if (mode === "off") return { status: "unsent", reason: "email_not_configured" };
    const issued = await issue(tx, {
      userId: user.id,
      startedAt: now,
      passwordFp: fp,
      ip: opts.ip ?? null,
      now,
      newest: recent[0],
    });
    return { status: "issued", issued };
  });
  if (step.status !== "issued") return step;

  const sent = await emailCode(user, step.issued.code, mode);
  if (sent === "busy") {
    await expireIssued(step.issued.id);
    return { status: "busy", reason: "email_busy", error: MSG.busy, retryAfterMs: 60_000 };
  }
  if (sent === "quota") {
    // Removed like a failed send: hours of refusals must not also use up the caps.
    await discardIssued(step.issued.id);
    return { status: "busy", reason: "email_quota", error: MSG.quota, retryAfterMs: 60 * 60_000 };
  }
  if (sent === "failed") {
    await discardIssued(step.issued.id);
    return { status: "unsent", reason: "email_failed" };
  }
  await retireEarlier(user.id, step.issued);
  return { status: "sent", challengeId: step.issued.id, sentTo: maskEmail(user.email) };
}

export async function verifyChallenge(challengeId: string, code: string): Promise<VerifyResult> {
  if (!isUuid(challengeId)) return { status: "dead", error: MSG.expired, account: null };
  const clean = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return { status: "invalid", error: MSG.badFormat };

  const now = new Date();
  return db.transaction(async (tx): Promise<VerifyResult> => {
    const [c] = await tx
      .select({ userId: loginChallenges.userId, passwordFp: loginChallenges.passwordFp })
      .from(loginChallenges)
      .where(eq(loginChallenges.id, challengeId))
      .limit(1);
    if (!c) return { status: "dead", error: MSG.expired, account: null };
    await lockAccount(tx, c.userId);

    // 🔴 Re-read the account: disabled, or its password changed since the code was sent → dead.
    const [user] = await tx.select().from(users).where(eq(users.id, c.userId)).limit(1);
    if (!user) return { status: "dead", error: MSG.expired, account: null };
    const account = refOf(user);
    const fp = passwordFingerprint(user.passwordHash);
    if (user.status !== "active" || c.passwordFp !== fp) return { status: "dead", error: MSG.expired, account };

    // Before the compare, so a code past the cap is never even checked.
    const wrongBefore = wrongCodes(await recentChallenges(tx, user.id, now), fp);
    if (wrongBefore >= MAX_WRONG_PER_DAY) return { status: "limited", error: MSG.tooManyWrong, account };

    // Count the attempt first, conditionally, so parallel guesses can't each see a free slot.
    const [row] = await tx
      .update(loginChallenges)
      .set({ attempts: sql`${loginChallenges.attempts} + 1` })
      .where(
        and(
          eq(loginChallenges.id, challengeId),
          isNull(loginChallenges.consumedAt),
          gt(loginChallenges.expiresAt, now),
          lt(loginChallenges.attempts, MAX_ATTEMPTS),
        ),
      )
      .returning({ codeHash: loginChallenges.codeHash, attempts: loginChallenges.attempts });
    if (!row) return { status: "dead", error: MSG.codeDead, account };

    if (!sameHash(row.codeHash, hashCode(challengeId, clean))) {
      const codeLeft = MAX_ATTEMPTS - row.attempts;
      const accountLeft = MAX_WRONG_PER_DAY - (wrongBefore + 1);
      if (accountLeft <= 0) return { status: "wrong", error: MSG.tooManyWrong, restart: true, account };
      if (codeLeft <= 0) {
        return { status: "wrong", error: "Too many wrong codes. Sign in again for a new one.", restart: true, account };
      }
      const left = Math.min(codeLeft, accountLeft);
      return {
        status: "wrong",
        error: `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.`,
        restart: false,
        account,
      };
    }

    // Single use: only one request can flip consumed_at.
    const claimed = await tx
      .update(loginChallenges)
      .set({ consumedAt: now })
      .where(and(eq(loginChallenges.id, challengeId), isNull(loginChallenges.consumedAt)))
      .returning({ id: loginChallenges.id });
    if (claimed.length === 0) return { status: "dead", error: MSG.used, account };

    // Recorded for Team & roles' two-step column: this login has passed a code.
    await tx
      .update(users)
      .set({ twoStepAt: now })
      .where(and(eq(users.id, user.id), isNull(users.twoStepAt)));

    return { status: "ok", user };
  });
}

/**
 * A fresh code for the same pending sign-in.
 *
 * 🔴 Only for the account's newest code that still works, only within 30
 * minutes of the password being proved (`started_at`, copied along), only for
 * the password it was proved with, and only 30 seconds after the account's
 * newest code of any kind — so an older challenge id cannot be used to dodge
 * the wait. The email caps apply as at sign-in. A failed email leaves the
 * code already sent working.
 */
export async function resendChallenge(challengeId: string, ip: string | null): Promise<ResendResult> {
  if (!isUuid(challengeId)) return { status: "dead", error: MSG.expired, account: null };
  const now = new Date();
  const mode = mailMode();

  const step = await db.transaction(
    async (tx): Promise<ResendResult | { status: "issued"; issued: Issued; user: User; account: AccountRef }> => {
      const [c] = await tx
        .select({ id: loginChallenges.id, userId: loginChallenges.userId, startedAt: loginChallenges.startedAt, passwordFp: loginChallenges.passwordFp })
        .from(loginChallenges)
        .where(eq(loginChallenges.id, challengeId))
        .limit(1);
      if (!c) return { status: "dead", error: MSG.expired, account: null };
      await lockAccount(tx, c.userId);

      const [user] = await tx.select().from(users).where(eq(users.id, c.userId)).limit(1);
      if (!user) return { status: "dead", error: MSG.expired, account: null };
      const account = refOf(user);
      const fp = passwordFingerprint(user.passwordHash);
      if (user.status !== "active" || c.passwordFp !== fp) return { status: "dead", error: MSG.expired, account };

      const recent = await recentChallenges(tx, user.id, now);
      if (wrongCodes(recent, fp) >= MAX_WRONG_PER_DAY) {
        return { status: "limited", reason: "too_many_wrong", error: MSG.tooManyWrong, retryAfterMs: null, account };
      }
      if (newestLive(recent, fp, now)?.id !== c.id) return { status: "dead", error: MSG.replaced, account };
      if (now.getTime() - c.startedAt.getTime() >= SIGN_IN_WINDOW_MS) return { status: "dead", error: MSG.tooOld, account };

      // From the newest code of ANY kind — sent, failed or used — not from this one.
      const cooldown = recent[0].createdAt.getTime() + RESEND_COOLDOWN_MS - now.getTime();
      if (cooldown > 0) {
        return {
          status: "wait",
          error: `Wait ${Math.ceil(cooldown / 1000)} seconds before asking for another code.`,
          retryAfterMs: cooldown,
          account,
        };
      }
      const wait = emailWaitMs(recent, now);
      if (wait > 0) {
        return { status: "limited", reason: "too_many_codes", error: tooManyCodes(wait, true), retryAfterMs: wait, account };
      }
      // No fail-open here: the person already has a working code.
      if (mode === "off") return { status: "unsent", reason: "email_not_configured", error: MSG.resendFailed, account };

      const issued = await issue(tx, {
        userId: user.id,
        startedAt: c.startedAt,
        passwordFp: fp,
        ip,
        now,
        newest: recent[0],
      });
      return { status: "issued", issued, user, account };
    },
  );
  if (step.status !== "issued") return step;

  const sent = await emailCode(step.user, step.issued.code, mode);
  if (sent !== "sent") {
    await expireIssued(step.issued.id);
    return {
      status: "unsent",
      reason: sent === "busy" ? "email_busy" : sent === "quota" ? "email_quota" : "email_failed",
      error: MSG.resendFailed,
      account: step.account,
    };
  }
  await retireEarlier(step.user.id, step.issued);
  return { status: "sent", challengeId: step.issued.id, sentTo: maskEmail(step.user.email), account: step.account };
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
