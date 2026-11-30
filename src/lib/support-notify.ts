import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { agencies, clients, platformMemberAgencies, supportMessages, supportTickets, users } from "@/db/schema";
import { EmailError, emailConfigured, sendEmail, type Outgoing } from "@/lib/reports/email";
import { sendForAgency } from "@/lib/email-domains/deliver";
import { appBaseUrl } from "@/lib/app-url";
import { headerSafe } from "@/lib/invite-email";
import { isOperatorRole } from "@/lib/roles";
import { isPlatformRoleName, platformAgencyScope, platformCan } from "@/lib/platform-roles";
import { PRIORITY_LABEL, categoryLabel, type TicketPriority } from "@/lib/support-shared";
import { PRODUCT_NAME } from "@/lib/brand";

/**
 * Support emails: who hears about a ticket, and what they are told.
 *
 *   - An agency opens a ticket, or replies on one → every platform-team member
 *     who can answer that agency's tickets, one email each.
 *   - The platform team replies → the person who raised the ticket, from the
 *     agency's own sender (`sendForAgency`).
 *
 * The page promises "We email the Verispend team as soon as you send it";
 * this module is what keeps that true.
 *
 * Called from the support routes inside `after()`, so the request never waits
 * on the provider. 🔴 Nothing here throws: a failed email is logged and the
 * ticket or reply it is about has already been saved. A notification must
 * never be the reason a ticket is lost.
 *
 * 🔴 An email carries the ticket's own text and nothing more — its subject,
 * the facts on its side panel, the one message that set it off, and a link.
 * Never the rest of the thread, and never a platform-team member's address to
 * an agency.
 */

/** A platform-team member who can answer one agency's tickets. */
export interface Recipient {
  email: string;
  name: string | null;
}

/**
 * Who on the platform team is emailed about a ticket from `agencyId`: an
 * active platform login with a verified address whose role may reply to
 * tickets (`support.reply`) in that agency — every agency for "all" roles,
 * assigned agencies only for the rest. No stored role is a superadmin, as
 * everywhere (`effectivePlatformRole`).
 */
export async function supportRecipients(agencyId: string): Promise<Recipient[]> {
  const rows = await db
    .select({
      email: users.email,
      name: users.name,
      role: users.role,
      platformRole: users.platformRole,
      // At most one row: (user_id, agency_id) is the table's primary key.
      assignedHere: platformMemberAgencies.agencyId,
    })
    .from(users)
    .leftJoin(
      platformMemberAgencies,
      and(eq(platformMemberAgencies.userId, users.id), eq(platformMemberAgencies.agencyId, agencyId)),
    )
    .where(
      and(
        inArray(users.role, ["superadmin", "staff"]),
        eq(users.status, "active"),
        isNotNull(users.emailVerifiedAt),
      ),
    )
    .orderBy(asc(users.email));

  return rows
    .filter((r) => {
      const stored = r.platformRole;
      /*
       * 🔴 A stored role this code doesn't know is NOBODY, checked before the
       * null test: passing it on as null would read it as superadmin. The same
       * rule `getSessionUser` applies to that login's own requests.
       */
      if (stored !== null && !isPlatformRoleName(stored)) return false;
      const member = { role: r.role, platformRole: stored, platformAgencyIds: r.assignedHere ? [agencyId] : [] };
      if (!platformCan(member, "support.reply")) return false;
      const scope = platformAgencyScope(member);
      return scope === "all" || (scope !== null && scope.includes(agencyId));
    })
    .map((r) => ({ email: r.email, name: r.name }));
}

/** The prefix that makes a ticket stand out in a full inbox. */
function priorityFlag(priority: TicketPriority): string {
  return priority === "urgent" ? "URGENT: " : priority === "high" ? "High: " : "";
}

/**
 * "URGENT: [Support #1042] Meta spend stopped updating - Salman Marketing".
 * The same for the opening message and every reply, so a mail app threads them.
 * Header-safe: the subject and the agency name were typed by people.
 */
export function platformSubject(t: { number: number; subject: string; agencyName: string; priority: TicketPriority }): string {
  return headerSafe(`${priorityFlag(t.priority)}[Support #${t.number}] ${t.subject} - ${t.agencyName}`);
}

/** "[Support #1042] Meta spend stopped updating" — what the agency's person sees. */
export function agencySubject(t: { number: number; subject: string }): string {
  return headerSafe(`[Support #${t.number}] ${t.subject}`);
}

/** One ticket, and the one message an email is about. */
interface TicketEvent {
  ticketId: string;
  number: number;
  subject: string;
  category: string;
  priority: TicketPriority;
  agencyId: string;
  agencyName: string;
  clientName: string | null;
  createdByUserId: string | null;
  createdByName: string | null;
  createdByEmail: string | null;
  message: { body: string; fromSupport: boolean; authorName: string | null; authorEmail: string | null };
}

async function loadEvent(ticketId: string, messageId: string): Promise<TicketEvent | null> {
  const [r] = await db
    .select({
      ticketId: supportTickets.id,
      number: supportTickets.number,
      subject: supportTickets.subject,
      category: supportTickets.category,
      priority: supportTickets.priority,
      agencyId: supportTickets.agencyId,
      agencyName: agencies.name,
      clientName: clients.name,
      createdByUserId: supportTickets.createdByUserId,
      createdByName: supportTickets.createdByName,
      createdByEmail: supportTickets.createdByEmail,
      body: supportMessages.body,
      fromSupport: supportMessages.fromSupport,
      authorName: supportMessages.authorName,
      authorEmail: supportMessages.authorEmail,
    })
    .from(supportMessages)
    .innerJoin(supportTickets, eq(supportTickets.id, supportMessages.ticketId))
    .leftJoin(agencies, eq(agencies.id, supportTickets.agencyId))
    .leftJoin(clients, eq(clients.id, supportTickets.clientId))
    .where(and(eq(supportMessages.id, messageId), eq(supportMessages.ticketId, ticketId)))
    .limit(1);
  if (!r) return null;
  return {
    ticketId: r.ticketId,
    number: r.number,
    subject: r.subject,
    category: r.category,
    priority: r.priority,
    agencyId: r.agencyId,
    agencyName: r.agencyName?.trim() || "Unknown agency",
    clientName: r.clientName ?? null,
    createdByUserId: r.createdByUserId,
    createdByName: r.createdByName,
    createdByEmail: r.createdByEmail,
    message: { body: r.body, fromSupport: r.fromSupport, authorName: r.authorName, authorEmail: r.authorEmail },
  };
}

function ticketUrl(ticketId: string): string | null {
  const base = appBaseUrl();
  return base ? `${base}/support/${ticketId}` : null;
}

/** "Jane Doe (jane@agency.com)", or whichever half is known. */
function person(name: string | null, email: string | null): string | null {
  const n = name?.trim() || null;
  const e = email?.trim() || null;
  if (n && e) return `${n} (${e})`;
  return n ?? e;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface Rendered {
  subject: string;
  text: string;
  html: string;
}

/**
 * Plain on purpose, in the inline-styled single column the invite email uses:
 * it has to read the same in Outlook and Gmail. Everything interpolated is
 * escaped — every string here was typed by someone.
 */
function render(input: {
  subject: string;
  heading: string;
  lead: string;
  facts: [string, string][];
  quoteLabel: string;
  body: string;
  url: string | null;
  button: string;
  noLink: string;
}): Rendered {
  const text = [
    input.lead,
    "",
    ...(input.facts.length ? [...input.facts.map(([k, v]) => `${k}: ${v}`), ""] : []),
    input.quoteLabel,
    input.body,
    "",
    input.url ? `${input.button}: ${input.url}` : input.noLink,
  ].join("\n");

  const facts = input.facts
    .map(
      ([k, v]) =>
        `<tr><td style="padding:2px 14px 2px 0;color:#6b6a65;white-space:nowrap;vertical-align:top;">${escapeHtml(k)}</td><td style="padding:2px 0;color:#1a1a18;">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  const action = input.url
    ? `<a href="${escapeHtml(input.url)}" style="display:inline-block;background:#1a1a18;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 18px;border-radius:8px;">${escapeHtml(input.button)}</a>`
    : `<p style="margin:0;font-size:13px;line-height:1.6;color:#6b6a65;">${escapeHtml(input.noLink)}</p>`;

  const html = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f6f4;padding:24px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e4df;border-radius:12px;">
      <tr><td style="padding:24px 24px 0 24px;">
        <h1 style="margin:0;font-size:18px;line-height:1.35;font-weight:600;color:#1a1a18;">${escapeHtml(input.heading)}</h1>
        <p style="margin:8px 0 0 0;font-size:14px;line-height:1.6;color:#44443f;">${escapeHtml(input.lead)}</p>
      </td></tr>${
        facts
          ? `
      <tr><td style="padding:14px 24px 0 24px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" style="font-size:13px;line-height:1.5;">${facts}</table></td></tr>`
          : ""
      }
      <tr><td style="padding:16px 24px 0 24px;">
        <p style="margin:0 0 6px 0;font-size:12px;color:#6b6a65;">${escapeHtml(input.quoteLabel)}</p>
        <div style="padding:12px 14px;border-left:3px solid #d6d5cf;background:#f6f6f4;font-size:14px;line-height:1.6;color:#1a1a18;">${escapeHtml(input.body).replace(/\r\n|\r|\n/g, "<br>")}</div>
      </td></tr>
      <tr><td style="padding:18px 24px 24px 24px;">${action}</td></tr>
    </table>
  </td></tr>
</table>`;

  return { subject: input.subject, text, html };
}

type Kind = "opened" | "reply";

/** To the platform team: a new ticket, or an agency's reply on one. */
function platformEmail(kind: Kind, e: TicketEvent): Rendered {
  const author = person(e.message.authorName, e.message.authorEmail) ?? "Someone";
  return render({
    subject: platformSubject(e),
    heading: kind === "opened" ? `New ticket #${e.number}` : `New reply on #${e.number}`,
    lead: kind === "opened" ? `New ticket from ${e.agencyName}.` : `New reply from ${e.agencyName}.`,
    facts: [
      ["Ticket", `#${e.number} ${e.subject}`],
      ["Agency", e.agencyName],
      ...(e.clientName ? ([["Client", e.clientName]] as [string, string][]) : []),
      ["Topic", categoryLabel(e.category)],
      ["Priority", PRIORITY_LABEL[e.priority] ?? "Normal"],
      ["Raised by", person(e.createdByName, e.createdByEmail) ?? "Unknown"],
    ],
    quoteLabel: `${author} wrote:`,
    body: e.message.body,
    url: ticketUrl(e.ticketId),
    button: "Open the ticket",
    noLink: "Open the Support inbox in the dashboard to answer it.",
  });
}

/** To whoever raised the ticket: the platform team's reply. No team member's address. */
function raiserEmail(e: TicketEvent): Rendered {
  return render({
    subject: agencySubject(e),
    heading: `Reply on ticket #${e.number}`,
    lead: `The ${PRODUCT_NAME} team replied to your ticket #${e.number}, "${e.subject}".`,
    facts: [],
    quoteLabel: "Their reply:",
    body: e.message.body,
    url: ticketUrl(e.ticketId),
    button: "Read it and reply on the ticket",
    noLink: "Open Support in your dashboard to read it and reply.",
  });
}

/** Pause before the one retry after the provider says "too many requests". */
const RATE_LIMIT_PAUSE_MS = 1_100;

/**
 * One platform email, with one retry if the provider is rate limiting.
 *
 * One email per person is several requests in a row, and the provider allows
 * only a few a second, shared with reports and sign-in codes. A 429 means it
 * was refused and nothing went out, so a second try after a pause is safe.
 * Nothing else is retried: after a 5xx or a dropped connection the email may
 * well have been delivered, and a retry could send it twice.
 */
async function sendToOne(msg: Outgoing): Promise<void> {
  try {
    await sendEmail(msg);
  } catch (err) {
    if (!(err instanceof EmailError) || err.providerStatus !== 429) throw err;
    await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_PAUSE_MS));
    await sendEmail(msg);
  }
}

async function emailPlatformTeam(kind: Kind, e: TicketEvent): Promise<void> {
  if (!emailConfigured()) {
    console.error(`[support-notify] ticket #${e.number}: email is not configured, so nobody on the platform team was told`);
    return;
  }
  const recipients = await supportRecipients(e.agencyId);
  if (recipients.length === 0) {
    console.error(
      `[support-notify] ticket #${e.number}: nobody who can answer ${e.agencyName}'s tickets has a verified email address`,
    );
    return;
  }
  const mail = platformEmail(kind, e);
  /*
   * One message per person, never one message to all of them: one refused
   * address cannot stop the others, and "reply all" cannot copy the whole team.
   * In turn, not all at once — see `sendToOne`.
   */
  for (const r of recipients) {
    try {
      await sendToOne({ ...mail, to: [r.email] });
    } catch (err) {
      console.error(`[support-notify] ticket #${e.number}: email to ${r.email} failed`, err);
    }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 🔴 The address on a ticket is a snapshot taken when it was raised. Someone
 * who has since left the agency — disabled, moved to another agency, or turned
 * into a client login — must not keep receiving its support conversation, so
 * the reply is emailed only while that login could still open the ticket.
 */
async function raiserCanStillOpen(e: TicketEvent): Promise<boolean> {
  if (!e.createdByUserId || !UUID.test(e.createdByUserId)) return false;
  const [u] = await db
    .select({ status: users.status, role: users.role, agencyId: users.agencyId })
    .from(users)
    .where(eq(users.id, e.createdByUserId))
    .limit(1);
  return Boolean(u && u.status === "active" && u.agencyId === e.agencyId && isOperatorRole(u.role));
}

async function emailRaiser(e: TicketEvent): Promise<void> {
  const to = e.createdByEmail?.trim();
  if (!to) return; // the shared login, or no address on record: nobody to tell
  if (!(await raiserCanStillOpen(e))) return;
  await sendForAgency(e.agencyId, { ...raiserEmail(e), to: [to] });
}

async function notify(kind: Kind, ticketId: string, messageId: string): Promise<void> {
  try {
    const e = await loadEvent(ticketId, messageId);
    if (!e) {
      console.error(`[support-notify] ticket ${ticketId}: message ${messageId} not found, nobody was emailed`);
      return;
    }
    if (e.message.fromSupport) {
      // The team never opens tickets, so only a reply from them goes back to the agency.
      if (kind === "reply") await emailRaiser(e);
      return;
    }
    await emailPlatformTeam(kind, e);
  } catch (err) {
    console.error(`[support-notify] ticket ${ticketId}: notification failed`, err);
  }
}

/** After an agency opens a ticket. Never throws — see the header. */
export function notifyTicketOpened(ticketId: string, messageId: string): Promise<void> {
  return notify("opened", ticketId, messageId);
}

/** After any reply: the agency's goes to the team, the team's to the agency. Never throws. */
export function notifyTicketReply(ticketId: string, messageId: string): Promise<void> {
  return notify("reply", ticketId, messageId);
}
