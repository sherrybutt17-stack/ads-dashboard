import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { createTicket, supportAuditContext } from "@/lib/support";
import { notifyTicketOpened } from "@/lib/support-notify";
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from "@/lib/support-shared";
import { rateLimit } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CreateSchema = z
  .object({
    subject: z.string().trim().min(3).max(160),
    category: z.enum(TICKET_CATEGORIES),
    priority: z.enum(TICKET_PRIORITIES),
    clientId: z.string().uuid().nullable().optional(),
    message: z.string().trim().min(1).max(10_000),
  })
  .strict();

/** Raise a ticket for the caller's own agency. */
export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const limit = rateLimit(`support:create:${session!.userId}`, 20, 60 * 60_000);
  if (!limit.ok) {
    return NextResponse.json(
      { error: "Too many tickets in the last hour. Try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) } },
    );
  }

  const parsed = CreateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }

  const result = await createTicket(session, parsed.data);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  void audit.record({
    action: "support.ticket_create",
    targetType: "support_ticket",
    targetId: result.id,
    clientId: parsed.data.clientId ?? null,
    agencyId: session!.agencyId,
    ...supportAuditContext(session, req),
    metadata: { number: result.number, category: parsed.data.category, priority: parsed.data.priority },
  });
  // Emails the platform team once the response has gone; never fails the request.
  after(() => notifyTicketOpened(result.id, result.messageId));
  return NextResponse.json({ ok: true, id: result.id, number: result.number });
}
