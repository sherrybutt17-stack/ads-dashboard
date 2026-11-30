import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { agencies, clients, supportMessages, supportTickets, users } from "@/db/schema";
import { isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { requestContext } from "@/lib/audit";
import type { SessionPayload } from "@/lib/session";
import { platformAgencyScope, platformCan } from "@/lib/platform-roles";
import {
  TICKET_LIST_LIMIT,
  type TicketCategory,
  type TicketCounts,
  type TicketMessageView,
  type TicketPriority,
  type TicketStatus,
  type TicketSummary,
} from "@/lib/support-shared";

/**
 * Support tickets.
 *
 * 🔴 The tenant rule, in one place: a superadmin sees every ticket; an agency
 * operator sees only tickets raised by their own agency; everyone else sees
 * none. Every read and write below goes through `scopeFor`, so a guessed
 * ticket id from another agency reads as "not found", never as someone else's
 * conversation.
 */

type Scope = { all: true } | { all: false; agencyIds: string[] } | null;

/**
 * Platform team by role (`support.view`, within their agencies); an agency
 * operator, their own agency.
 */
export function scopeFor(session: SessionPayload | null): Scope {
  if (isSuperadmin(session)) {
    if (!platformCan(session, "support.view")) return null;
    const scope = platformAgencyScope(session);
    if (scope === "all") return { all: true };
    return { all: false, agencyIds: [...(scope ?? [])] };
  }
  if (isAgencyOperator(session) && session!.agencyId) return { all: false, agencyIds: [session!.agencyId] };
  return null;
}

function scopeWhere(scope: Exclude<Scope, null>) {
  if (scope.all) return undefined;
  if (scope.agencyIds.length === 0) return sql`false`;
  return inArray(supportTickets.agencyId, scope.agencyIds);
}

/** May this session reply and change status? Agencies on their own; the team by role. */
export function mayAct(session: SessionPayload | null): boolean {
  return isSuperadmin(session) ? platformCan(session, "support.reply") : isAgencyOperator(session);
}

/**
 * Forensics for a support action's audit row.
 *
 * 🔴 The row is filed under the TICKET's agency, so that agency reads it in
 * its own audit log — which shows the IP. For a platform-team member that
 * would hand their IP and browser to every agency they answer, so their rows
 * carry neither. An agency's own actions keep both, as everywhere else.
 */
export function supportAuditContext(
  session: SessionPayload | null,
  req: Request,
): { ip: string | null; userAgent: string | null } {
  return isSuperadmin(session) ? { ip: null, userAgent: null } : requestContext(req);
}

/** Name and email to stamp on a ticket or message — snapshots, see the schema note. */
async function authorFor(session: SessionPayload): Promise<{ name: string | null; email: string | null }> {
  if (session.userId === "shared") return { name: "Shared login", email: null };
  const [u] = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);
  return { name: u?.name?.trim() || null, email: u?.email ?? null };
}

function summaryColumns() {
  return {
    id: supportTickets.id,
    number: supportTickets.number,
    subject: supportTickets.subject,
    category: supportTickets.category,
    priority: supportTickets.priority,
    status: supportTickets.status,
    agencyName: agencies.name,
    clientName: clients.name,
    createdByName: supportTickets.createdByName,
    createdByEmail: supportTickets.createdByEmail,
    createdAt: supportTickets.createdAt,
    lastMessageAt: supportTickets.lastMessageAt,
    lastMessageFromSupport: supportTickets.lastMessageFromSupport,
    messageCount: sql<number>`(SELECT COUNT(*)::int FROM ${supportMessages} m WHERE m.ticket_id = ${supportTickets.id})`,
  };
}

type SummaryRow = {
  [K in keyof ReturnType<typeof summaryColumns>]: unknown;
};

function toSummary(r: SummaryRow): TicketSummary {
  return {
    id: r.id as string,
    number: Number(r.number),
    subject: r.subject as string,
    category: r.category as string,
    priority: r.priority as TicketPriority,
    status: r.status as TicketStatus,
    agencyName: (r.agencyName as string | null) ?? "Unknown agency",
    clientName: (r.clientName as string | null) ?? null,
    createdByName: (r.createdByName as string | null) ?? null,
    createdByEmail: (r.createdByEmail as string | null) ?? null,
    createdAt: (r.createdAt as Date).toISOString(),
    lastMessageAt: (r.lastMessageAt as Date).toISOString(),
    lastMessageFromSupport: Boolean(r.lastMessageFromSupport),
    messageCount: Number(r.messageCount ?? 0),
  };
}

/** Newest activity first, at most `TICKET_LIST_LIMIT`. */
export async function listTickets(session: SessionPayload | null): Promise<TicketSummary[] | null> {
  const scope = scopeFor(session);
  if (!scope) return null;
  const rows = await db
    .select(summaryColumns())
    .from(supportTickets)
    .leftJoin(agencies, eq(agencies.id, supportTickets.agencyId))
    .leftJoin(clients, eq(clients.id, supportTickets.clientId))
    .where(scopeWhere(scope))
    .orderBy(desc(supportTickets.lastMessageAt))
    .limit(TICKET_LIST_LIMIT);
  return rows.map(toSummary);
}

/**
 * The filter and "waiting on a reply" counts, over every ticket in scope.
 *
 * 🔴 Counted here, in SQL, not from `listTickets`' rows: the list stops at
 * `TICKET_LIST_LIMIT`, and counting what it loaded would quietly drop
 * everything older — including tickets still waiting on a reply.
 */
export async function ticketCounts(session: SessionPayload | null): Promise<TicketCounts | null> {
  const scope = scopeFor(session);
  if (!scope) return null;
  const [r] = await db
    .select({
      all: sql<number>`COUNT(*)::int`,
      open: sql<number>`(COUNT(*) FILTER (WHERE ${supportTickets.status} = 'open'))::int`,
      inProgress: sql<number>`(COUNT(*) FILTER (WHERE ${supportTickets.status} = 'in_progress'))::int`,
      resolved: sql<number>`(COUNT(*) FILTER (WHERE ${supportTickets.status} = 'resolved'))::int`,
      waiting: sql<number>`(COUNT(*) FILTER (WHERE ${supportTickets.status} <> 'resolved' AND NOT ${supportTickets.lastMessageFromSupport}))::int`,
    })
    .from(supportTickets)
    .where(scopeWhere(scope));
  const all = Number(r?.all ?? 0);
  const resolved = Number(r?.resolved ?? 0);
  return {
    all,
    active: all - resolved,
    open: Number(r?.open ?? 0),
    in_progress: Number(r?.inProgress ?? 0),
    resolved,
    waiting: Number(r?.waiting ?? 0),
  };
}

export async function getTicket(
  session: SessionPayload | null,
  id: string,
): Promise<{ ticket: TicketSummary; messages: TicketMessageView[] } | null> {
  const scope = scopeFor(session);
  if (!scope || !isUuid(id)) return null;
  const [row] = await db
    .select(summaryColumns())
    .from(supportTickets)
    .leftJoin(agencies, eq(agencies.id, supportTickets.agencyId))
    .leftJoin(clients, eq(clients.id, supportTickets.clientId))
    .where(and(eq(supportTickets.id, id), scopeWhere(scope)))
    .limit(1);
  if (!row) return null;
  const messages = await db
    .select()
    .from(supportMessages)
    .where(eq(supportMessages.ticketId, id))
    .orderBy(asc(supportMessages.createdAt));
  /*
   * 🔴 The platform team's addresses stay on the server. An agency sees who
   * answered by name; hiding the address in the markup still sent it to the
   * browser in the page data, where anyone can read it.
   */
  const viewerIsPlatform = isSuperadmin(session);
  return {
    ticket: toSummary(row),
    messages: messages.map((m) => ({
      id: m.id,
      authorName: m.authorName,
      authorEmail: m.fromSupport && !viewerIsPlatform ? null : m.authorEmail,
      fromSupport: m.fromSupport,
      body: m.body,
      createdAt: m.createdAt.toISOString(),
    })),
  };
}

/** Clients the session's agency owns, for the "which client is this about" picker. */
export async function clientOptionsFor(session: SessionPayload | null): Promise<{ id: string; name: string }[]> {
  if (!isAgencyOperator(session) || !session!.agencyId) return [];
  return db
    .select({ id: clients.id, name: clients.name })
    .from(clients)
    .where(and(eq(clients.agencyId, session!.agencyId), sql`${clients.status} <> 'archived'`))
    .orderBy(asc(clients.name));
}

export type CreateResult =
  | { ok: true; id: string; number: number; messageId: string }
  | { ok: false; error: string; status: number };

export async function createTicket(
  session: SessionPayload | null,
  input: {
    subject: string;
    category: TicketCategory;
    priority: TicketPriority;
    clientId?: string | null;
    message: string;
  },
): Promise<CreateResult> {
  if (!isAgencyOperator(session) || isSuperadmin(session)) return { ok: false, error: "forbidden", status: 403 };
  // A ticket belongs to an agency; the pre-tenancy shared login has none.
  if (!session!.agencyId) return { ok: false, error: "This login has no agency to raise a ticket for.", status: 400 };

  if (input.clientId) {
    // The client must be the caller's own — never a guessed id from another agency.
    const [c] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(and(eq(clients.id, input.clientId), eq(clients.agencyId, session!.agencyId)))
      .limit(1);
    if (!c) return { ok: false, error: "That client is not in your agency.", status: 400 };
  }

  const author = await authorFor(session!);
  const fromSupport = isSuperadmin(session);
  const created = await db.transaction(async (tx) => {
    const [t] = await tx
      .insert(supportTickets)
      .values({
        agencyId: session!.agencyId,
        clientId: input.clientId || null,
        subject: input.subject,
        category: input.category,
        priority: input.priority,
        createdByUserId: session!.userId,
        createdByName: author.name,
        createdByEmail: author.email,
        lastMessageFromSupport: fromSupport,
      })
      .returning({ id: supportTickets.id, number: supportTickets.number });
    const [m] = await tx
      .insert(supportMessages)
      .values({
        ticketId: t.id,
        authorUserId: session!.userId,
        authorName: author.name,
        authorEmail: author.email,
        fromSupport,
        body: input.message,
      })
      .returning({ id: supportMessages.id });
    return { ...t, messageId: m.id };
  });
  return { ok: true, id: created.id, number: created.number, messageId: created.messageId };
}

export type MutateResult =
  | { ok: true; status: TicketStatus; agencyId: string }
  | { ok: false; error: string; status: number };

export type ReplyResult =
  | { ok: true; status: TicketStatus; agencyId: string; messageId: string; fromSupport: boolean }
  | { ok: false; error: string; status: number };

/**
 * A reply. From the platform team it moves an open ticket to "in progress";
 * from the agency it reopens a resolved one, because a reply to a closed ticket
 * means it is not actually done.
 */
export async function addReply(session: SessionPayload | null, id: string, body: string): Promise<ReplyResult> {
  const scope = scopeFor(session);
  if (!scope || !mayAct(session)) return { ok: false, error: "forbidden", status: 403 };
  if (!isUuid(id)) return { ok: false, error: "not found", status: 404 };

  const fromSupport = isSuperadmin(session);
  const author = await authorFor(session!);
  const now = new Date();

  const done = await db.transaction(async (tx) => {
    /*
     * 🔴 The status is read INSIDE the transaction, with the row locked. Read
     * before it, two writes at once — a reply and a status change, or two
     * replies — both start from the same old status, and the later write puts
     * that old status back: a ticket support just resolved is reopened, or an
     * agency's reply to a resolved ticket leaves it resolved. FOR UPDATE makes
     * the second wait and then see what the first wrote.
     */
    const [t] = await tx
      .select({ status: supportTickets.status, agencyId: supportTickets.agencyId })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, id), scopeWhere(scope)))
      .limit(1)
      .for("update");
    if (!t) return null;

    const next: TicketStatus = fromSupport
      ? t.status === "open" ? "in_progress" : t.status
      : t.status === "resolved" ? "open" : t.status;

    const [m] = await tx
      .insert(supportMessages)
      .values({
        ticketId: id,
        authorUserId: session!.userId,
        authorName: author.name,
        authorEmail: author.email,
        fromSupport,
        body,
      })
      .returning({ id: supportMessages.id });
    await tx
      .update(supportTickets)
      .set({
        status: next,
        lastMessageAt: now,
        lastMessageFromSupport: fromSupport,
        updatedAt: now,
        resolvedAt: next === "resolved" ? undefined : null,
      })
      .where(eq(supportTickets.id, id));
    return { status: next, agencyId: t.agencyId, messageId: m.id };
  });
  if (!done) return { ok: false, error: "not found", status: 404 };
  return { ok: true, ...done, fromSupport };
}

/**
 * Status changes. The platform team may set any status; an agency may only
 * mark its own ticket resolved or reopen it — "in progress" is the platform
 * team's word to give.
 *
 * An agency reopening a resolved ticket is saying "this isn't fixed", the same
 * as a reply would: it becomes waiting on the platform team, is counted in the
 * inbox's "waiting on a reply", and moves to the top of the list.
 */
export async function setStatus(session: SessionPayload | null, id: string, status: TicketStatus): Promise<MutateResult> {
  const scope = scopeFor(session);
  if (!scope || !mayAct(session)) return { ok: false, error: "forbidden", status: 403 };
  const platform = isSuperadmin(session);
  if (!platform && status === "in_progress") {
    return { ok: false, error: "Only the platform team can mark a ticket in progress.", status: 403 };
  }
  if (!isUuid(id)) return { ok: false, error: "not found", status: 404 };
  const now = new Date();

  const done = await db.transaction(async (tx) => {
    // Locked for the same reason as in `addReply`: "was it resolved?" must be the answer at the moment of the write.
    const [t] = await tx
      .select({ status: supportTickets.status, agencyId: supportTickets.agencyId })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, id), scopeWhere(scope)))
      .limit(1)
      .for("update");
    if (!t) return null;

    const reopened = !platform && t.status === "resolved" && status === "open";
    await tx
      .update(supportTickets)
      .set({
        status,
        updatedAt: now,
        resolvedAt: status === "resolved" ? now : null,
        ...(reopened ? { lastMessageFromSupport: false, lastMessageAt: now } : {}),
      })
      .where(eq(supportTickets.id, id));
    return { agencyId: t.agencyId };
  });
  if (!done) return { ok: false, error: "not found", status: 404 };
  return { ok: true, status, agencyId: done.agencyId };
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}
