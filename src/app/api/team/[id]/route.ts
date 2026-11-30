import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, superadminGuard } from "@/lib/auth";
import { PLATFORM_ROLES, platformCan } from "@/lib/platform-roles";
import { ID_SHAPE, updateMember } from "@/lib/team";
import * as audit from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ChangeSchema = z
  .object({
    platformRole: z.enum(PLATFORM_ROLES).optional(),
    // Not `.uuid()`: see `ID_SHAPE` — Growth Guild's own agency would fail it.
    agencyIds: z.array(z.string().regex(ID_SHAPE)).max(500).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .strict();

/**
 * Change a team member's role, assigned agencies or status. The ladder, the
 * "always one superadmin" rule and the audit rows are in `updateMember`.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await superadminGuard();
  if (denied) return denied;
  const session = (await getSessionUser())!;
  if (!platformCan(session, "team.manage")) {
    return NextResponse.json({ error: "Your role can't manage the team." }, { status: 403 });
  }
  const { id } = await params;
  const parsed = ChangeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Check the role and agencies." }, { status: 400 });
  }
  if (Object.keys(parsed.data).length === 0) {
    return NextResponse.json({ error: "Nothing to change." }, { status: 400 });
  }

  const result = await updateMember(session, id, parsed.data, audit.requestContext(req));
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true });
}
