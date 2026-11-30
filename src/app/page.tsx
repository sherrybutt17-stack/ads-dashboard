import { redirect } from "next/navigation";
import { listClientsForSession } from "@/lib/clients";
import { listAdAccounts } from "@/lib/meta/accounts";
import { googleAccountNamesForDisplay } from "@/lib/google/accounts";
import { tiktokAdvertiserNamesForDisplay } from "@/lib/tiktok/accounts";
import { quickHealthReport } from "@/lib/health";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { platformAgencyScope, platformCan } from "@/lib/platform-roles";
import { mayRunOwnAgency, platformLandingPath } from "@/lib/user-access";
import { AddClientButton } from "@/components/AddClientButton";
import { BookRollupPanel } from "@/components/BookRollup";
import { BookKpis } from "@/components/BookKpis";
import { PageTitle } from "@/components/PageTitle";
import { BookPacingPanel } from "@/components/BookPacing";
import { ChurnRiskPanel } from "@/components/ChurnRisk";
import { ClientCards, adConnection } from "@/components/ClientCards";
import { getClientBranding } from "@/lib/branding-store";
import { accentFor } from "@/lib/branding";
import { loadBook, loadChurn } from "@/lib/metrics/book";
import { loadBookPacing } from "@/lib/book-pacing-load";
import { AgencyShell } from "@/components/AgencyShell";
import { getAgencySettings } from "@/lib/branding-store";
import { billingGateForSession } from "@/lib/verispend/access";

export const dynamic = "force-dynamic";

export default async function ClientsPage() {
  const session = await getSessionUser();
  /*
   * 🔴 Self-serve (Verispend) billing. A new agency that has not chosen a plan
   * starts on the plan page; one whose dashboards are paused, or whose plan
   * has ended, starts on Billing. Every agency that existed before those plans
   * has no billing row and reads "exempt", as does every platform login, so
   * for them this page is exactly what it was. The gate never throws; the
   * catch is belt and braces, and also reads as "exempt".
   */
  if (session?.role === "agency") {
    const gate = await billingGateForSession(session).catch(() => null);
    if (gate?.kind === "needs_plan") redirect("/billing/plan");
    if (gate?.kind === "blocked") redirect("/billing");
  }
  /*
   * A platform role without `clients.view` has no client list to open, and
   * must not land on the staff "Clients" page with its Add client pitch: it
   * starts on the first page its role can open instead. No role lacks it
   * today; this keeps the day one does from showing a page of locked doors.
   */
  if (isSuperadmin(session) && !platformCan(session, "clients.view")) {
    redirect(platformLandingPath(session));
  }
  const staff = isAgencyOperator(session);
  /*
   * 🔴 "Add client" files the new client under the session's OWN agency. For
   * the platform team that is Growth Guild's — outside an assigned member's
   * scope, so the client would vanish from their list the moment it was made
   * — and the API refuses it without `home.manage` (`mayRunOwnAgency`).
   */
  const canAddClients = mayRunOwnAgency(session);
  /*
   * Removing a client is a write to an agency's book: the platform team's
   * read-only roles (support agent, engineer) are refused it by the server, so
   * the card does not offer it to them either.
   */
  const canRemoveClients = staff && (!isSuperadmin(session) || platformCan(session, "clients.edit"));
  /*
   * 🔴 Scoped at the QUERY, not only in the filter below.
   *
   * `listClients()` returned every row in the database, and the filter that
   * followed dropped the ones this session may not see. That is safe exactly
   * until someone adds a line above the filter — a count, a "syncing now"
   * banner, a sort — that reads `rows`. The tenant boundary should not depend
   * on nobody ever touching the variable holding the other tenants' data.
   */
  const rows = await listClientsForSession(session);
  /*
   * 🔴 The visible set is computed ONCE and the roll-up is built from it.
   *
   * Totalling `rows` instead would put every tenant's spend behind one number
   * on a page a client-role user can open — the aggregate is not anonymous when
   * the reader knows they are one of three accounts in it.
   */
  const visible = rows.filter((c) => c.status !== "archived");

  /*
   * Both agency-facing, and loaded only when they will be rendered.
   *
   * 🔴 The churn panel is staff-only and must stay that way. Nobody should read
   * "you look like you are about to leave" about their own account, and the
   * whole point of the thing is a conversation that happens before the client
   * has that thought.
   *
   * Loaded together but failing apart: each returns its own error and the client
   * list below works without either.
   */
  const [book, churn, bookPacing] = staff
    ? await Promise.all([
        loadBook(visible),
        loadChurn(visible),
        /*
         * Staff-only for the same reason the per-client panel is: a budget is a
         * commercial term, and which clients are off it is an agency-side
         * conversation.
         */
        loadBookPacing(visible),
      ])
    : [null, null, null];
  const churnLevel = new Map(
    (churn?.report.flagged ?? []).map((c) => [c.slug, c.level]),
  );

  /*
   * The sidebar wears the agency's own name. `getAgencySettings` never throws —
   * branding is chrome and must not be able to take down a page of real numbers
   * — so a settings-table failure costs the word above the nav, nothing else.
   */
  const brandName = session
    ? ((await getAgencySettings(session.agencyId)).agencyName ?? null)
    : null;

  /*
   * 🔴 Every platform's accounts, not Meta's alone. Counting Meta only
   * labelled a TikTok-only client "Meta not connected" and filed it under
   * "Not connected yet" — see `adConnection`.
   *
   * 🔴 Google and TikTok are each read ONCE for the whole list, not per card.
   * Everything inside the map below runs for every client at once, on a pool
   * of ten connections; a Google and a TikTok read per card put two more
   * queries per client into that queue, for one column apiece. Only the visible
   * ids are asked for, so the tenant boundary is still the one drawn above.
   *
   * Both degrade to an empty map: a failure, or a deploy ahead of either
   * table's migration, costs every card that platform's half of its ad line,
   * never the agency its whole client list.
   */
  const visibleIds = visible.map((c) => c.id);
  const [googleNames, tiktokNames] = await Promise.all([
    googleAccountNamesForDisplay(visibleIds),
    tiktokAdvertiserNamesForDisplay(visibleIds),
  ]);

  const clients = await Promise.all(
    visible.map(async (c) => {
      const [meta, branding] = await Promise.all([
        listAdAccounts(c.id),
        /*
         * The card wears the client's OWN accent — the same colour their
         * dashboard is painted in — so a card and the page it opens are
         * recognisably the same place. `getClientBranding` never throws and
         * falls back to `NO_BRANDING`, which `accentFor` turns into the
         * generated accent for this client id: a colour still follows the
         * client, never their position in the list, so archiving one never
         * repaints the rest.
         */
        getClientBranding(c.id),
      ]);
      const ads = adConnection({
        meta: meta.map((a) => a.accountName),
        // No entry is no live account — the readers list only clients with one.
        google: googleNames.get(c.id) ?? [],
        tiktok: tiktokNames.get(c.id) ?? [],
      });
      return {
        id: c.id,
        name: c.name,
        slug: c.slug,
        adLabel: ads.label,
        /*
         * A member of a shared sub-account has no location of its own, and is
         * never shown the holder's sub-account name: this list renders for
         * client-role users too, and that name is the other business's.
         */
        ghlLocationName:
          c.ghlShareInstallationId && !c.ghlLocationId ? "GoHighLevel (shared)" : c.ghlLocationName,
        firstWebhookAt: c.firstWebhookAt,
        // No webhookUrl: this list renders for client-role users too, and the
        // token in it is the GHL shared secret. Nothing here rendered it.
        adAccounts: ads.count,
        ghlConnected: Boolean(c.ghlLocationId || c.ghlShareInstallationId),
        accent: accentFor(c.id, branding),
        ...(await quickHealthReport(c).then((h) => ({ health: h.level, healthReason: h.reason }))),
        churn: churnLevel.get(c.slug),
      };
    }),
  );

  /*
   * 🔴 One currency, or no cards. `byCurrency` groups the book by the currency
   * spend was priced in, and stacking a headline number on top of two of them
   * would be adding dollars to pounds — the panel below deliberately breaks
   * those out for exactly that reason, and a KPI row that quietly summed them
   * would undo it in the most prominent place on the page.
   */
  const headline =
    book && book.rollup.singleCurrency && book.rollup.byCurrency.length === 1
      ? book.rollup.byCurrency[0]
      : null;

  const subtitle = staff
    ? `${clients.length} active ${clients.length === 1 ? "client" : "clients"}${
        book ? ` · last ${book.days} days` : ""
      }`
    : `${clients.length} ${clients.length === 1 ? "dashboard" : "dashboards"} shared with your account`;

  return (
    <AgencyShell
      session={session}
      brandName={brandName}
      action={canAddClients ? <AddClientButton /> : undefined}
    >
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title={staff ? "Clients" : "Your dashboards"}
          subtitle={subtitle}
        />

        {headline && book && <BookKpis t={headline} days={book.days} />}

        {clients.length === 0 ? (
          <EmptyState
            staff={staff}
            canAddClients={canAddClients}
            assignedOnly={Array.isArray(platformAgencyScope(session))}
          />
        ) : (
          <>
            {/*
             * `|| book.error` matters: a failed roll-up returns an EMPTY book, so
             * gating on row count alone would hide the very state that explains
             * why the totals are missing — and the panel would simply vanish,
             * which is the silent-omission failure this product exists to replace.
             */}
            {book && (book.rollup.rows.length > 0 || book.error) && (
              <BookRollupPanel
                book={book.rollup}
                days={book.days}
                error={book.error}
              />
            )}
            {bookPacing && (
              <BookPacingPanel
                pacing={bookPacing.pacing}
                error={bookPacing.error}
              />
            )}
            {churn && (
              <ChurnRiskPanel report={churn.report} error={churn.error} />
            )}
            <ClientCards clients={clients} staff={canRemoveClients} />
          </>
        )}
      </main>
    </AgencyShell>
  );
}

function EmptyState({
  staff,
  canAddClients,
  assignedOnly,
}: {
  staff: boolean;
  /** May add a client here — an agency operator, or a platform role with `home.manage`. */
  canAddClients: boolean;
  /** A platform role that works only in the agencies it is assigned to. */
  assignedOnly: boolean;
}) {
  if (staff && !canAddClients) {
    /*
     * A platform role that can't add clients: an empty list is a fact about
     * the agencies it works in, not an invitation, so no hero and no button.
     */
    return (
      <div
        className="rounded-[var(--radius-lg)] border border-dashed p-10 text-center"
        style={{ borderColor: "var(--border-strong)" }}
      >
        <h2
          className="text-base font-semibold"
          style={{ color: "var(--section-ink, var(--text-primary))" }}
        >
          No client accounts to show
        </h2>
        <p
          className="mx-auto mt-2 max-w-md text-sm"
          style={{ color: "var(--text-secondary)" }}
        >
          {assignedOnly
            ? "No client accounts in your agencies yet. An admin chooses which agencies you work in, on Team & roles."
            : "No agency has added a client account yet."}
        </p>
      </div>
    );
  }
  if (!staff) {
    return (
      <div
        className="rounded-[var(--radius-lg)] border border-dashed p-10 text-center"
        style={{ borderColor: "var(--border-strong)" }}
      >
        <h2
          className="text-base font-semibold"
          style={{ color: "var(--section-ink, var(--text-primary))" }}
        >
          No dashboards yet
        </h2>
        <p
          className="mx-auto mt-2 max-w-md text-sm"
          style={{ color: "var(--text-secondary)" }}
        >
          No dashboards have been shared with your account yet. Contact your
          agency to get access.
        </p>
      </div>
    );
  }
  /*
   * The staff version is a pitch, so it gets the hero panel; the viewer version
   * above is a dead end they cannot act on, and dressing "ask someone else" up
   * as an offer would be the wrong tone entirely.
   */
  return (
    <div className="card-hero flex flex-col items-start gap-1 px-8 py-10 sm:px-10">
      <span className="eyebrow" style={{ color: "rgba(255,255,255,0.72)" }}>
        Get started
      </span>
      <h2 className="text-[24px] leading-tight font-semibold tracking-[-0.02em]">
        No clients yet
      </h2>
      <p
        className="mt-2 max-w-[52ch] text-sm leading-relaxed"
        style={{ color: "rgba(255,255,255,0.82)" }}
      >
        Add your first client to connect their GoHighLevel sub-account and Meta
        ad account. The setup wizard verifies each connection before saving it.
      </p>
      <div className="mt-6">
        <AddClientButton />
      </div>
    </div>
  );
}
