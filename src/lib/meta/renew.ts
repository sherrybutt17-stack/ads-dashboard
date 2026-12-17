import { and, asc, eq, inArray, isNotNull, lt, ne } from "drizzle-orm";
import { db } from "@/db";
import { clients, metaAdAccounts } from "@/db/schema";
import { encrypt } from "@/lib/crypto";
import { discoverMetaAccounts } from "./connect";

/**
 * "Renew all Facebook sign-ins": one Facebook sign-in refreshes every saved
 * sign-in in an agency that the signing-in Facebook login can still reach.
 *
 * ── Why ───────────────────────────────────────────────────────────────
 *
 * A "Continue with Facebook" token lasts ~60 days, and Facebook will not
 * extend one from the server: re-exchanging a still-valid long-lived token
 * returns a token with the SAME end date. Tested against the live app on
 * 17 Dec 2026 (new token string, identical expiry). Only a person signing in
 * again yields a fresh 60 days. Until this existed, that meant one sign-in per
 * client: one agency reconnected 41 clients one by one.
 *
 * ── What it touches, and what it deliberately does not ────────────────
 *
 *  - Only ad accounts of non-archived clients in THIS agency.
 *  - Only accounts whose saved sign-in EXPIRES (`token_expires_at` set). A
 *    pasted never-expiring token, and an account riding the shared system-user
 *    token (no token of its own), are left exactly as they are: overwriting
 *    either with a 60-day user token would make a permanent connection mortal.
 *  - Only accounts this Facebook login can reach now — the same discovery the
 *    account picker uses. One it can't reach keeps its old sign-in and date, and
 *    is reported back, so the operator knows someone else must sign in too.
 *  - Never a sign-in that already lasts at least as long as the new one.
 *
 * No ad account is attached, removed or moved between clients: only the stored
 * credential and its end date change.
 */

export interface ExpiringSignin {
  /** `meta_ad_accounts.id` */
  id: string;
  adAccountId: string;
  accountName: string | null;
  clientName: string;
  /** When the saved sign-in ends. Never null here: only expiring ones are listed. */
  tokenExpiresAt: Date;
}

/**
 * Every ad account in the agency whose saved Facebook sign-in will end, soonest
 * first: what a renewal works on, and what the Connections page lists.
 */
export async function listExpiringMetaSignins(agencyId: string): Promise<ExpiringSignin[]> {
  const rows = await db
    .select({
      id: metaAdAccounts.id,
      adAccountId: metaAdAccounts.adAccountId,
      accountName: metaAdAccounts.accountName,
      clientName: clients.name,
      tokenExpiresAt: metaAdAccounts.tokenExpiresAt,
    })
    .from(metaAdAccounts)
    .innerJoin(clients, eq(clients.id, metaAdAccounts.clientId))
    .where(
      and(
        eq(clients.agencyId, agencyId),
        ne(clients.status, "archived"),
        ne(metaAdAccounts.status, "removed"),
        isNotNull(metaAdAccounts.tokenEncrypted),
        isNotNull(metaAdAccounts.tokenExpiresAt),
      ),
    )
    .orderBy(asc(metaAdAccounts.tokenExpiresAt), asc(clients.name), asc(metaAdAccounts.adAccountId));
  return rows.filter((r): r is ExpiringSignin => r.tokenExpiresAt !== null);
}

export interface RenewPlan<T> {
  /** Reachable, and the new sign-in lasts longer. */
  renew: T[];
  /** Reachable, but the saved sign-in already lasts at least as long. */
  alreadyLonger: T[];
  /** This Facebook login can't reach the ad account. */
  unreachable: T[];
}

/** Pure: which saved sign-ins the new one should replace. */
export function planRenewal<T extends { adAccountId: string; tokenExpiresAt: Date }>(
  signins: readonly T[],
  reachable: ReadonlySet<string>,
  /** When the new sign-in ends; null means it never does. */
  newExpiresAt: Date | null,
): RenewPlan<T> {
  const plan: RenewPlan<T> = { renew: [], alreadyLonger: [], unreachable: [] };
  for (const s of signins) {
    if (!reachable.has(s.adAccountId)) plan.unreachable.push(s);
    else if (newExpiresAt !== null && s.tokenExpiresAt.getTime() >= newExpiresAt.getTime()) {
      plan.alreadyLonger.push(s);
    } else plan.renew.push(s);
  }
  return plan;
}

export interface RenewResult {
  /** Expiring sign-ins in the agency when the renewal ran. */
  total: number;
  /** Replaced with the new sign-in. */
  renewed: number;
  /** Reachable, but already lasting at least as long; left alone. */
  alreadyLonger: number;
  /** Not reachable by this Facebook login; left on their old sign-in. */
  unreachable: ExpiringSignin[];
}

export async function renewAgencyMetaSignins(
  agencyId: string,
  accessToken: string,
  expiresAt: Date | null,
): Promise<RenewResult> {
  const signins = await listExpiringMetaSignins(agencyId);
  // Nothing to renew: don't even ask Facebook.
  if (signins.length === 0) return { total: 0, renewed: 0, alreadyLonger: 0, unreachable: [] };

  const reachable = new Set((await discoverMetaAccounts(accessToken)).map((a) => a.adAccountId));
  const plan = planRenewal(signins, reachable, expiresAt);

  let renewed = 0;
  if (plan.renew.length > 0) {
    const done = await db
      .update(metaAdAccounts)
      .set({ tokenEncrypted: encrypt(accessToken), tokenExpiresAt: expiresAt, updatedAt: new Date() })
      .where(
        and(
          inArray(
            metaAdAccounts.id,
            plan.renew.map((s) => s.id),
          ),
          /*
           * 🔴 The write carries every rule the read applied, not just the ids
           * it found. Between the two, an account can be removed (its token
           * cleared — renewing would quietly re-arm access we were asked to give
           * up), its client archived or moved, or a permanent token pasted over
           * it. Each of those must win over a renewal that started first.
           */
          inArray(
            metaAdAccounts.clientId,
            db
              .select({ id: clients.id })
              .from(clients)
              .where(and(eq(clients.agencyId, agencyId), ne(clients.status, "archived"))),
          ),
          ne(metaAdAccounts.status, "removed"),
          isNotNull(metaAdAccounts.tokenEncrypted),
          isNotNull(metaAdAccounts.tokenExpiresAt),
          // Never shorten one: another renewal may have landed in between.
          expiresAt ? lt(metaAdAccounts.tokenExpiresAt, expiresAt) : undefined,
        ),
      )
      .returning({ id: metaAdAccounts.id });
    renewed = done.length;
  }

  return {
    total: signins.length,
    renewed,
    alreadyLonger: plan.alreadyLonger.length,
    unreachable: plan.unreachable,
  };
}
