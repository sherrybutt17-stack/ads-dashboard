import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { addReply, supportAuditContext } from "@/lib/support";
import { notifyTicketReply } from "@/lib/support-notify";
import { rateLimit } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ReplySchema = z.object({ body: z.string().trim().min(1).max(10_000) }).strict();

/**
 * Reply on a ticket. Agency operators reach only their own agency's tickets
 * and superadmins reach all of them; `addReply` applies that scope, so another
 * agency's ticket id answers 404.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const limit = rateLimit(`support:reply:${session!.userId}`, 120, 60 * 60_000);
  if (!limit.ok) {
    return NextResponse.json(
      { error: "Too many replies in the last hour. Try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) } },
    );
  }

  const { id } = await params;
  const parsed = ReplySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Write a message first." }, { status: 400 });
  }

  const result = await addReply(session, id, parsed.data.body);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  void audit.record({
    action: "support.reply",
    targetType: "support_ticket",
    targetId: id,
    agencyId: result.agencyId,
    ...supportAuditContext(session, req),
    metadata: { status: result.status },
  });
  // An agency's reply emails the platform team; the team's emails whoever raised it. After the response, never failing it.
  after(() => notifyTicketReply(id, result.messageId));
  return NextResponse.json({ ok: true, status: result.status });
}
