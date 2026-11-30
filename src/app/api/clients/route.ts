import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import {
  createClient,
  listClientsForSession,
  webhookUrlFor,
} from "@/lib/clients";
import { listAdAccounts } from "@/lib/meta/accounts";
import { quickHealthReport } from "@/lib/health";
import { isValidTimeZone } from "@/lib/dates";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { ownAgencyDenied } from "@/lib/user-access";
import { assertLocationIdAvailable } from "@/lib/ghl/oauth";
import * as audit from "@/lib/audit";
import { clientCreationRefusal } from "@/lib/verispend/access";
import { onClientCountChanged } from "@/lib/verispend/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CreateSchema = z.object({
  name: z.string().min(1).max(120),
  // Validate against a real IANA zone: an invalid value later crashes every
  // render path that feeds it to Intl / Postgres `AT TIME ZONE`.
  timezone: z
    .string()
    .default("America/Los_Angeles")
    .refine(isValidTimeZone, "Invalid IANA timezone"),
  ghlLocationId: z.string().trim().optional(),
  ghlToken: z.string().trim().optional(),
});

export async function GET() {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const rows = await listClientsForSession(session);
  const withHealth = await Promise.all(
    rows.map(async (c) => {
      const accounts = await listAdAccounts(c.id);
      return {
        id: c.id,
        name: c.name,
        slug: c.slug,
        timezone: c.timezone,
        status: c.status,
        adAccountCount: accounts.length,
        primaryAccountName:
          accounts.find((a) => a.isPrimary)?.accountName ??
          accounts[0]?.accountName ??
          null,
        ghlLocationName: c.ghlLocationName,
        // Deliberately NOT webhookUrl. `clients.webhookToken` doubles as the GHL
        // shared secret, so anyone holding it can forge lead and stage-transition
        // events into the append-only ledger. Nothing renders it from here; the
        // per-client GET returns it for the setup page that actually needs it.
        firstWebhookAt: c.firstWebhookAt,
        lastWebhookAt: c.lastWebhookAt,
        lastSyncedAt: c.lastSyncedAt,
        ...(await quickHealthReport(c).then((h) => ({ health: h.level, healthReason: h.reason }))),
      };
    }),
  );
  return NextResponse.json({ clients: withHealth });
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  /*
   * 🔴 The new client is filed under the CALLER's agency (below). For a
   * platform login that is Growth Guild's own — not an agency an assigned
   * member works in, so their new client would 404 back at them — and only
   * superadmins and admins run it (`mayRunOwnAgency`).
   */
  const refused = ownAgencyDenied(session, "add clients to Growth Guild's own account");
  if (refused) return refused;
  /*
   * Verispend billing: an agency on the self-serve plans adds clients only with
   * a plan (and, on the free trial, up to its cap). Every agency without an
   * `agency_billing` row — all that existed before it — gets null here, after
   * one primary-key read.
   */
  const billing = await clientCreationRefusal(session!.agencyId);
  if (billing) return NextResponse.json({ error: billing.error }, { status: billing.status });
  const body = await req.json().catch(() => null);
  const parsed = CreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    /*
     * The tenant comes from the SESSION, never from `parsed.data`. The request
     * body is caller input, and a body that could name its own agency would let
     * anyone file a client under someone else's — a write across the tenant
     * boundary, from the one endpoint whose whole job is creating rows.
     */
    // A typed location id must not name another tenant's live install.
    if (parsed.data.ghlLocationId) {
      await assertLocationIdAvailable(
        session!.agencyId,
        parsed.data.ghlLocationId,
      );
    }
    const client = await createClient({
      ...parsed.data,
      agencyId: session!.agencyId,
    });
    // Verispend billing: Stripe's quantity follows the client count. A no-op without a subscription.
    after(() => onClientCountChanged(client.agencyId));
    void audit.record({
      action: "client.create",
      targetType: "client",
      targetId: client.id,
      clientId: client.id,
      metadata: { name: client.name, slug: client.slug },
      ...audit.requestContext(req),
    });
    return NextResponse.json(
      {
        client: {
          id: client.id,
          name: client.name,
          slug: client.slug,
          webhookUrl: webhookUrlFor(client),
        },
      },
      { status: 201 },
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create client" },
      { status: 500 },
    );
  }
}
