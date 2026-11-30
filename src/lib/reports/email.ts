import { FREE_MAIL_DOMAINS, addressOf, formatFrom } from "@/lib/email-domains/identity";
import { PRODUCT_NAME } from "@/lib/brand";

/**
 * Sending an email.
 *
 * One provider, one `fetch`, two environment variables. Resend by default
 * because its REST surface is a single POST and its free tier covers a book
 * this size; the API base is overridable for anything that speaks the same
 * shape.
 *
 * A third, optional: `RESEND_AGENCY_API_KEY`, for agencies that send from
 * their own verified domain (`account: "agency"`). Every agency email goes
 * through `sendForAgency` in `src/lib/email-domains/deliver.ts`, which decides
 * which account and which From to use — this module only sends.
 *
 * ── 🔴 Unconfigured is a supported state, and it is the DEFAULT ────────
 *
 * Same rule as the written summaries and the PDF renderer: with no key set,
 * `emailConfigured()` is false, the schedule UI says so, and the cron reports
 * "not configured" rather than failing. Nothing in this product should degrade
 * into a button that does nothing.
 *
 * ── 🔴 The sender domain is the part that cannot be skipped ────────────
 *
 * `REPORT_FROM` must be an address on a domain with SPF, DKIM and DMARC
 * published, verified with the provider. This is not optional polish: mail from
 * an unauthenticated domain is filed as spam by Gmail and Outlook, and a client
 * report that silently lands in a junk folder is worse than one that was never
 * sent — the agency believes it arrived and the client believes it never did.
 * `senderProblem()` exists so that failure is stated up front rather than
 * discovered in a meeting.
 */

export interface EmailConfig {
  key: string;
  from: string;
  /** Override for a compatible API or a self-hosted relay. */
  url: string;
  /** Where replies go, if not the sender. */
  replyTo?: string;
}

const DEFAULT_URL = "https://api.resend.com/emails";

/**
 * The sender address. `REPORT_FROM` is the documented name; `RESEND_FROM` is
 * accepted too, because it is the name people reach for next to
 * `RESEND_API_KEY` — and a deployment configured that way used to report
 * "email not configured" with a perfectly good, verified sender sitting in its
 * environment, which nothing on screen could explain.
 */
function senderAddress(): string | undefined {
  return process.env.REPORT_FROM || process.env.RESEND_FROM || undefined;
}

export function emailConfig(): EmailConfig | null {
  const key = process.env.RESEND_API_KEY;
  const configured = senderAddress();
  if (!key || !configured) return null;
  return {
    key,
    /*
     * The ADDRESS is the environment's; the NAME is the product's. Any name in
     * the variable is replaced, so renaming the product never waits on an
     * environment change, and an agency's mail on our address reads
     * "<Agency> via Verispend" (`platformSenderName`).
     */
    from: formatFrom(PRODUCT_NAME, addressOf(configured)),
    url: process.env.RESEND_API_URL || DEFAULT_URL,
    replyTo: process.env.REPORT_REPLY_TO || undefined,
  };
}

export function emailConfigured(): boolean {
  return emailConfig() !== null;
}

/**
 * Which Resend team a message goes through.
 *
 * `platform` is our own sender above. `agency` is the separate team that holds
 * the domains agencies verify for themselves (`src/lib/email-domains/`), reached
 * with its own Full-access key so that key can never touch the platform team's
 * domains — or the other products that share it.
 */
export type EmailAccount = "platform" | "agency";

/** The agency-domains team's key, or null on a deployment without the feature. */
export function agencyEmailKey(): string | null {
  return process.env.RESEND_AGENCY_API_KEY || null;
}

export function agencyEmailConfigured(): boolean {
  return agencyEmailKey() !== null;
}

/**
 * Why this sender will not work, if it will not.
 *
 * Deliberately narrow — it catches the shapes that are certainly wrong rather
 * than trying to validate deliverability, which cannot be known from a string.
 * A free-mail sender is the one that matters: DMARC on `gmail.com` is `p=reject`
 * and mail claiming to be from it will be rejected outright, not merely
 * filtered.
 */
export function senderProblem(from: string): string | null {
  const match = from.match(/<([^>]+)>\s*$/);
  const address = (match ? match[1] : from).trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
    return "REPORT_FROM is not a valid email address.";
  }
  const domain = address.split("@")[1].toLowerCase();
  if (FREE_MAIL_DOMAINS.includes(domain)) {
    return `${domain} publishes DMARC p=reject, so mail claiming to be from it will be rejected rather than delivered. Use an address on your own domain.`;
  }
  return null;
}

export class EmailError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** True when the operator can fix this by changing configuration. */
    readonly configurable: boolean,
    /**
     * The provider's HTTP status, when the provider actually answered. Null
     * when the message was refused before any request left this process.
     *
     * 🔴 The difference decides whether a send may be retried another way.
     * Null or a 4xx means nothing was sent; anything else — a 5xx, or no
     * EmailError at all because the network failed — means the provider may
     * have delivered it, and a second attempt could reach the inbox twice. See
     * `sendForAgency`.
     */
    readonly providerStatus: number | null = null,
    /**
     * The provider's own name for the error, when it gave one (Resend:
     * "rate_limit_exceeded", "daily_quota_exceeded", ...). One HTTP status can
     * mean different things — a per-second limit and a used-up quota are both
     * 429 — and only the name tells a moment's wait from a day's.
     */
    readonly providerCode: string | null = null,
  ) {
    super(message);
    this.name = "EmailError";
  }
}

export interface Outgoing {
  to: readonly string[];
  subject: string;
  html: string;
  /** Plain-text alternative. Never optional — see below. */
  text: string;
  /**
   * Overrides the configured sender. Required for the agency account, where
   * the address is the agency's own; on the platform account it is used to put
   * the agency's name on our address.
   */
  from?: string;
  /** Overrides the configured Reply-To. */
  replyTo?: string;
}

export async function sendEmail(
  msg: Outgoing,
  opts: { signal?: AbortSignal; account?: EmailAccount } = {},
): Promise<{ id: string | null }> {
  let key: string;
  let url: string;
  let from: string;
  let replyTo: string | undefined;

  if (opts.account === "agency") {
    const agencyKey = agencyEmailKey();
    if (!agencyKey) {
      throw new EmailError("Custom sending domains are not configured.", 503, true);
    }
    if (!msg.from) throw new EmailError("An agency send needs a from address.", 400, false);
    /*
     * Always Resend itself, never `RESEND_API_URL`. That override exists for
     * the platform sender (a relay, or a dead address on a local copy); the
     * agency team is a Resend team by definition — its domains were verified
     * through Resend's API.
     */
    key = agencyKey;
    url = DEFAULT_URL;
    from = msg.from;
    replyTo = msg.replyTo;
  } else {
    const cfg = emailConfig();
    if (!cfg) {
      throw new EmailError("Email is not configured.", 503, true);
    }
    key = cfg.key;
    url = cfg.url;
    from = msg.from ?? cfg.from;
    replyTo = msg.replyTo ?? cfg.replyTo;
    const problem = senderProblem(from);
    if (problem) throw new EmailError(problem, 503, true);
  }

  if (msg.to.length === 0) {
    throw new EmailError("No recipients.", 400, true);
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    signal: opts.signal,
    body: JSON.stringify({
      from,
      to: [...msg.to],
      subject: msg.subject,
      html: msg.html,
      /*
       * 🔴 A plain-text part on every message, always.
       *
       * HTML-only mail scores badly with every spam filter, and a report that
       * lands in junk is the failure mode this whole feature has to avoid. It
       * also covers the readers — watches, screen readers, text-mode clients —
       * for whom the HTML is nothing at all.
       */
      text: msg.text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });

  const body = (await res.json().catch(() => null)) as
    | { id?: string; message?: string; name?: string }
    | null;

  if (!res.ok) {
    throw new EmailError(
      body?.message ?? `Email provider returned ${res.status}`,
      res.status,
      // 401/403 is a bad key; 422 is usually an unverified sending domain.
      res.status === 401 || res.status === 403 || res.status === 422,
      res.status,
      typeof body?.name === "string" ? body.name : null,
    );
  }

  return { id: body?.id ?? null };
}
