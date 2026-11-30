import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { setStatus, supportAuditContext } from "@/lib/support";
import { TICKET_STATUSES } from "@/lib/support-shared";
import * as audit from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const StatusSchema = z.object({ status: z.enum(TICKET_STATUSES) }).strict();

/**
 * Change a ticket's status. The platform team may set any status; an agency
 * may resolve or reopen its own ticket only — `setStatus` enforces both that
 * and the tenant scope.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const { id } = await params;
  const parsed = StatusSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }

  const result = await setStatus(session, id, parsed.data.status);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  void audit.record({
    action: "support.status",
    targetType: "support_ticket",
    targetId: id,
    agencyId: result.agencyId,
    ...supportAuditContext(session, req),
    metadata: { status: result.status },
  });
  return NextResponse.json({ ok: true, status: result.status });
}
