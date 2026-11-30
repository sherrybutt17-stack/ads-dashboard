import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth";
import { platformAgencyScope, platformCan } from "@/lib/platform-roles";
import { loadIntegrationsOverview } from "@/lib/platform-integrations";
import { KIND_LABEL, NO_AGENCIES_ASSIGNED, type IntegrationKind } from "@/lib/integrations-shared";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { IntegrationsTable } from "@/components/IntegrationsTable";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

const KIND_ORDER: IntegrationKind[] = ["crm", "meta", "google", "tiktok", "alerts"];

/**
 * Platform admin — every connected account, per client, in the agencies this
 * member may see.
 *
 * 🔴 The platform team only (`integrations.view`), like `/agencies`: an agency
 * operator must never see another agency's clients or accounts, so this
 * redirects before loading anything. A member limited to assigned agencies
 * gets only those, filtered in the database. Read-only throughout: see
 * `lib/platform-integrations.ts`.
 */
export default async function IntegrationsPage() {
  const session = await getSessionUser();
  if (!platformCan(session, "integrations.view")) redirect("/");
  const scope = platformAgencyScope(session);
  const assigned = scope === "all" ? null : (scope ?? []);
  const unassigned = assigned !== null && assigned.length === 0;

  const data = await loadIntegrationsOverview(new Date(), assigned);
  const t = data.totals;
  const breakdown = KIND_ORDER.filter((k) => t.byKind[k])
    .map((k) => `${t.byKind[k]} ${KIND_LABEL[k]}`)
    .join(" · ");

  return (
    <AgencyShell session={session} brandName={`${PRODUCT_NAME} admin`}>
      <main className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title="Integrations"
          subtitle={`${
            assigned
              ? "Every account connected by clients in the agencies assigned to you."
              : "Every account connected by every client, across all agencies."
          } Only the ${PRODUCT_NAME} team sees this page.`}
        />

        <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Kpi
            label="Connections live"
            value={String(t.connectionsLive)}
            note={
              <>
                {breakdown || "No accounts connected"}
                <br />
                across {t.activeClients} active {t.activeClients === 1 ? "client" : "clients"}
              </>
            }
          />
          <Kpi
            label="Needs attention"
            value={String(t.needsAttention)}
            note={
              unassigned
                ? NO_AGENCIES_ASSIGNED
                : t.needsAttention === 0
                  ? "Every client account is connected and receiving data"
                  : `client ${t.needsAttention === 1 ? "account" : "accounts"} across ${t.agenciesNeedingAttention} ${
                      t.agenciesNeedingAttention === 1 ? "agency" : "agencies"
                    }: broken connection, or CRM silent for 3+ days`
            }
            tone={t.needsAttention > 0 ? "warning" : undefined}
          />
        </div>

        <IntegrationsTable rows={data.clients} emptyNote={unassigned ? NO_AGENCIES_ASSIGNED : undefined} />

        {t.otherClients > 0 && (
          <p className="mt-3 text-[12px]" style={{ color: "var(--text-muted)" }}>
            {t.otherClients} paused or archived {t.otherClients === 1 ? "client is" : "clients are"} not shown or
            counted.
          </p>
        )}
      </main>
    </AgencyShell>
  );
}

function Kpi({
  label,
  value,
  note,
  tone,
}: {
  label: string;
  value: string;
  note?: React.ReactNode;
  tone?: "warning";
}) {
  return (
    <div
      className="rounded-[var(--radius-lg)] p-4"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <div className="text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
        {label}
      </div>
      <div
        className="mt-3 text-[28px] leading-none font-semibold tracking-[-0.02em] tabular-nums"
        style={{ color: tone === "warning" ? "var(--status-warning)" : "var(--text-primary)" }}
      >
        {value}
      </div>
      {note && (
        <div className="mt-2 text-[12px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
          {note}
        </div>
      )}
    </div>
  );
}
