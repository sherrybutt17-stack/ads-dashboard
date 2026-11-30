import "server-only";
import { NextResponse } from "next/server";
import { createSessionToken, SESSION_COOKIE, type SessionPayload } from "@/lib/session";
import { allowedSlugsForUser } from "@/lib/users";
import type { User } from "@/db/schema";

/** The session a user signs in to — their role and, for a client, their dashboards. */
export async function payloadForUser(user: Pick<User, "id" | "agencyId" | "role">): Promise<SessionPayload> {
  const slugs = user.role === "client" ? await allowedSlugsForUser(user.id) : [];
  return { userId: user.id, agencyId: user.agencyId, role: user.role, slugs };
}

/**
 * The response that completes a sign-in: the session cookie, and where the
 * browser should land. A client with a single dashboard goes straight to it;
 * everyone else to the (role-filtered) client list.
 */
export async function sessionResponse(payload: SessionPayload, ttlMs: number): Promise<NextResponse> {
  const redirect =
    payload.role === "client" && payload.slugs.length === 1 ? `/c/${payload.slugs[0]}` : "/";
  const res = NextResponse.json({ ok: true, role: payload.role, redirect });
  const token = await createSessionToken(payload, Date.now(), ttlMs);
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.floor(ttlMs / 1000),
  });
  return res;
}
