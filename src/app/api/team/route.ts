import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, superadminGuard } from "@/lib/auth";
import { PLATFORM_ROLES, platformCan } from "@/lib/platform-roles";
import { ID_SHAPE, inviteMember } from "@/lib/team";
import { rateLimit } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const InviteSchema = z
  .object({
    email: z.string().trim().email(),
    name: z.string().trim().max(120).optional(),
    platformRole: z.enum(PLATFORM_ROLES),
    // Not `.uuid()`: see `ID_SHAPE` — Growth Guild's own agency would fail it.
    agencyIds: z.array(z.string().regex(ID_SHAPE)).max(500).optional(),
  })
  .strict();

/**
 * Invite a platform-team member. Superadmins and admins only, and strictly
 * down the ladder: an admin can't invite an admin or a superadmin. The checks,
 * the all-or-nothing creation and the audit row are in `inviteMember`.
 */
export async function POST(req: NextRequest) {
  const denied = await superadminGuard();
  if (denied) return denied;
  const session = (await getSessionUser())!;
  if (!platformCan(session, "team.manage")) {
    return NextResponse.json({ error: "Your role can't invite team members." }, { status: 403 });
  }
  const limit = rateLimit(`team:invite:${session.userId}`, 30, 60 * 60_000);
  if (!limit.ok) {
    return NextResponse.json({ error: "Too many invites in the last hour." }, { status: 429 });
  }

  const parsed = InviteSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Check the email, role and agencies." }, { status: 400 });
  }

  const result = await inviteMember(session, parsed.data, audit.requestContext(req));
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, id: result.id, link: result.link }, { status: 201 });
}
