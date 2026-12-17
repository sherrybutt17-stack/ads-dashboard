import { notFound, redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { pipelineStages } from "@/db/schema";
import { getClientForSession, webhookUrlFor } from "@/lib/clients";
import { askAllowedForClient } from "@/lib/ai/access";
import { runHealthChecks } from "@/lib/health";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { platformCan } from "@/lib/platform-roles";
import { getInstallationForClient, isOauthConfigured } from "@/lib/ghl/oauth";
import { listAdAccounts } from "@/lib/meta/accounts";
import { listExpiringMetaSignins } from "@/lib/meta/renew";
import { listGoogleAccounts } from "@/lib/google/accounts";
import { isGoogleConfigured } from "@/lib/google/oauth";
import { HealthChecklist } from "@/components/HealthChecklist";
import { tagMappingAllowed } from "@/lib/tag-funnel";
import { loadSharePanel } from "@/lib/ghl/share-panel";
import { SetupWizard } from "@/components/SetupWizard";
import { BrandingSettings } from "@/components/BrandingSettings";
import { getClientBranding } from "@/lib/branding-store";
import { LeadSourceSettings } from "@/components/LeadSourceSettings";
import { AlertSettings } from "@/components/AlertSettings";
import { ReportSchedule } from "@/components/ReportSchedule";
import { BudgetSettings } from "@/components/BudgetSettings";
import { describeDestination } from "@/lib/alerts/send";
import { RemoveClient } from "@/components/RemoveClient";
import { getLeadAttributionBreakdown } from "@/lib/metrics/queries";
import { trailingWindowInclusive } from "@/lib/dates";
import { isMetaConnectConfigured } from "@/lib/meta/oauth";
import { isTiktokConnectConfigured } from "@/lib/tiktok/oauth";
import { activeTiktokAccountsForDisplay } from "@/lib/tiktok/accounts";
import { AppShell } from "@/components/AppShell";
import { ClientSideNav } from "@/components/ClientSideNav";
import { PageTitle } from "@/components/PageTitle";

export const dynamic = "force-dynamic";

export default async function SetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{
    metaStash?: string;
    googleStash?: string;
    tiktokStash?: string;
    /** Set when "Renew all Facebook sign-ins" has just come back: how many are now fresh, of how many. */
    metaRenewed?: string;
    metaRenewTotal?: string;
  }>;
}) {
  const { slug } = await params;
  /*
   * Set when Facebook, Google or TikTok has just redirected back here after
   * consent; each opens its own account picker. Bounded and character-checked
   * because they reach a fetch URL — the server re-verifies each against this
   * client regardless, so this is defence in depth rather than the check itself.
   */
  const sp = await searchParams;
  const validStash = (v: unknown) =>
    typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
  const stash = validStash(sp.metaStash);
  const googleStash = validStash(sp.googleStash);
  const tiktokStash = validStash(sp.tiktokStash);
  /*
   * The outcome of "Renew all Facebook sign-ins": two counts and nothing else.
   * Which accounts were left on their old sign-in is read from the database
   * below, so no account name ever travels in a URL.
   */
  const count = (v: unknown) => (typeof v === "string" && /^\d{1,5}$/.test(v) ? Number(v) : null);
  const renewedCount = count(sp.metaRenewed);
  const renewTotal = count(sp.metaRenewTotal);
  const metaRenewal =
    renewedCount !== null && renewTotal !== null && renewedCount <= renewTotal
      ? { renewed: renewedCount, total: renewTotal }
      : null;
  /*
   * Setup belongs to whoever runs the account — an agency owner for their own
   * clients, and us for anyone's. It is closed to the client-role viewer, who
   * would find token management and health internals here. The proxy blocks
   * them too; this is defence in depth.
   */
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect(`/c/${slug}`);

  /*
   * Scoped read, then the grant check. `getClientForSession` already applies
   * both the tenant and — for a client-role login — the slug grant, so a
   * client belonging to another agency is `null` here and renders the same
   * 404 as one that does not exist. `canAccessSlug` below is kept as the
   * redirect-to-home behaviour for a signed-in user hitting a slug they do
   * not hold, which is a nicer landing than a bare not-found.
   */
  const client = await getClientForSession(session, slug);
  if (!client) notFound();

  /*
   * 🔴 A platform role without `clients.edit` (support agent, engineer) reads
   * this page to look into a problem, and changes nothing on it: every write
   * from it is refused (`requestAllowedFor`), connection flows included. So it
   * is shown the state, not the controls — and never the webhook URL, whose
   * token is the GHL shared secret: holding it is enough to post leads and
   * stage changes into this client's ledger. A sign-in coming back is not
   * opened for it either; it could not have started one.
   */
  const readOnly = isSuperadmin(session) && !platformCan(session, "clients.edit");

  const stages = await db
    .select()
    .from(pipelineStages)
    .where(eq(pipelineStages.clientId, client.id))
    .orderBy(pipelineStages.displayOrder);

  const [
    health,
    installation,
    leadBreakdown,
    adAccounts,
    googleAccounts,
    tiktokAccounts,
    branding,
    alertDestination,
    tagsAllowed,
    share,
    expiringSignins,
  ] = await Promise.all([
    // Raw upstream errors are superadmin-only — an agency owner legitimately
    // reads this page and still must not read our infrastructure back off it.
    runHealthChecks(client, { superadmin: isSuperadmin(session) }),
    getInstallationForClient(client.id),
    getLeadAttributionBreakdown(
      client.id,
      trailingWindowInclusive(30, client.timezone),
      { mode: client.paidLeadFilter, tag: client.paidLeadTag },
    ),
    listAdAccounts(client.id),
    listGoogleAccounts(client.id),
    // Returns `{ accounts, error }` rather than throwing — its table arrives by
    // migration, and a deploy landing ahead of one must not take the whole
    // setup page down over a platform this client may not even use.
    activeTiktokAccountsForDisplay(client.id),
    getClientBranding(client.id),
    describeDestination(client.id),
    tagMappingAllowed(client),
    // "Share this sub-account": this client's place in a shared GoHighLevel sub-account.
    loadSharePanel(client, session),
    /*
     * Every Facebook sign-in in this client's AGENCY that will end, not just
     * this client's: one "Renew all" sign-in renews them all, so the list it
     * acts on is shown where the button is. Whoever may open this page may see
     * every client of the agency — an agency login sees its whole agency, and
     * a platform member only reaches agencies in its scope.
     */
    listExpiringMetaSignins(client.agencyId),
  ]);

  return (
    <AppShell
      nav={
        <ClientSideNav
          slug={slug}
          brandName={branding.displayName ?? client.name}
          session={session}
          staff
          brandingEditable={branding.clientEditable}
          askHref={askAllowedForClient(client) ? `/c/${slug}/ask` : undefined}
        />
      }
    >
      <main className="mx-auto w-full max-w-[900px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle title="Connections" subtitle={client.name} />
        <div className="flex flex-col gap-5">
        {readOnly && (
          <p
            role="note"
            className="rounded-[var(--radius)] border px-4 py-3 text-[13px]"
            style={{ borderColor: "var(--border-strong)", color: "var(--text-secondary)" }}
          >
            Your role can view this page but not change connections.
          </p>
        )}
        <HealthChecklist clientId={client.id} initial={health} />

        {/*
          Read-only: the settings around the wizard keep showing what is set,
          with their controls switched off (`ReadOnlyWhen`), since a save from
          this role could only be refused. The wizard hides its own controls,
          leaving the stage lists openable; the health check stays live, since
          re-testing is a read.
        */}
        <ReadOnlyWhen readOnly={readOnly}>
        <LeadSourceSettings
          clientId={client.id}
          initialMode={client.paidLeadFilter}
          initialTag={client.paidLeadTag}
          breakdown={leadBreakdown}
          countedByTags={client.crmMappingMode === "tags"}
        />

        <BrandingSettings
          clientId={client.id}
          slug={client.slug}
          clientName={client.name}
          initial={branding}
        />
        </ReadOnlyWhen>

        <SetupWizard
          clientId={client.id}
          slug={client.slug}
          readOnly={readOnly}
          webhookUrl={readOnly ? null : webhookUrlFor(client)}
          oauthAvailable={isOauthConfigured()}
          installation={
            installation
              ? {
                  locationId: installation.locationId,
                  locationName: installation.locationName,
                  installedAt: installation.installedAt.toISOString(),
                  uninstalledAt:
                    installation.uninstalledAt?.toISOString() ?? null,
                }
              : null
          }
          initial={{
            ghlLocationId: client.ghlLocationId ?? "",
            ghlLocationName: client.ghlLocationName,
            ghlAuthMethod: client.ghlAuthMethod,
            hasGhlToken: Boolean(client.ghlTokenEncrypted),
            clientTimezone: client.timezone,
            firstWebhookAt: client.firstWebhookAt?.toISOString() ?? null,
          }}
          metaAccounts={adAccounts.map((a) => ({
            id: a.id,
            adAccountId: a.adAccountId,
            accountName: a.accountName,
            currency: a.currency,
            timezone: a.timezone,
            isPrimary: a.isPrimary,
            status: a.status,
          }))}
          metaConnectConfigured={isMetaConnectConfigured()}
          metaStash={readOnly ? null : stash}
          metaSignins={expiringSignins.map((s) => ({
            id: s.id,
            adAccountId: s.adAccountId,
            accountName: s.accountName,
            clientName: s.clientName,
            endsAt: s.tokenExpiresAt.toISOString(),
          }))}
          metaRenewal={readOnly ? null : metaRenewal}
          googleConfigured={isGoogleConfigured()}
          googleStash={readOnly ? null : googleStash}
          googleAccounts={googleAccounts.map((a) => ({
            id: a.id,
            customerId: a.customerId,
            accountName: a.accountName,
            currency: a.currency,
            timezone: a.timezone,
            isPrimary: a.isPrimary,
            status: a.status,
          }))}
          tiktokConfigured={isTiktokConnectConfigured()}
          tiktokStash={readOnly ? null : tiktokStash}
          tiktokAccounts={tiktokAccounts.accounts.map((a) => ({
            id: a.id,
            advertiserId: a.advertiserId,
            advertiserName: a.advertiserName,
            currency: a.currency,
            timezone: a.timezone,
            status: a.status as "active" | "paused" | "removed",
          }))}
          tagMapping={{ allowed: tagsAllowed, mode: client.crmMappingMode }}
          share={share}
          stages={stages.map((s) => ({
            id: s.id,
            name: s.ghlStageName,
            pipelineName: s.ghlPipelineName,
            canonicalStage: s.canonicalStage,
            discoveredFromWebhook: s.discoveredFromWebhook,
          }))}
        />

        <ReadOnlyWhen readOnly={readOnly}>
        <AlertSettings clientId={client.id} initial={alertDestination} />

        {/*
          Below the alerts, because both are outbound and they read as a pair:
          one fires the moment a lead lands, the other summarises a period. The
          schedule needs the client's timezone — the send hour is theirs, not
          the server's.
        */}
        <ReportSchedule clientId={client.id} timezone={client.timezone} />

        {/*
          The commercial term the dashboard's pacing is measured against. Sits
          with the other per-client settings rather than on the dashboard
          itself: it is agreed once and changed rarely, and an editable target
          beside the panel judging performance against it invites the target to
          move instead of the spend.
        */}
        {/*
          Currency comes from the primary ad account, not from the client: a
          budget is compared against that account's spend, so labelling it with
          anything else would be a wrong answer wearing a correct symbol.
        */}
        <BudgetSettings
          clientId={client.id}
          currency={
            adAccounts.find((a) => a.isPrimary)?.currency ??
            adAccounts[0]?.currency ??
            "USD"
          }
        />

        {/* Nothing here but the button, so a role that can't press it doesn't see it. */}
        {!readOnly && (
        <RemoveClient
          clientId={client.id}
          clientName={client.name}
          shared={
            share.role === "member" && share.holder
              ? { role: "member", holderName: share.holder.name }
              : share.role === "holder"
                ? {
                    role: "holder",
                    holderName: client.name,
                    others: share.clients.filter((c) => !c.isHolder && !c.archived).map((c) => c.name),
                  }
                : null
          }
        />
        )}
        </ReadOnlyWhen>
        </div>
      </main>
    </AppShell>
  );
}

/**
 * Settings shown to a role that may not change them: the same components,
 * with every control inside switched off by one disabled fieldset — so a
 * button that could only be refused cannot be pressed, without each component
 * needing a mode of its own. Laid out as the column it sits in.
 */
function ReadOnlyWhen({ readOnly, children }: { readOnly: boolean; children: React.ReactNode }) {
  if (!readOnly) return <>{children}</>;
  return (
    <fieldset disabled className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
      {children}
    </fieldset>
  );
}
