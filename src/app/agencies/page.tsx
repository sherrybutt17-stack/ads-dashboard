import type { CSSProperties } from "react";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth";
import { platformAgencyScope, platformCan } from "@/lib/platform-roles";
import { loadPlatformOverview } from "@/lib/platform-admin";
import { NO_AGENCIES_ASSIGNED } from "@/lib/integrations-shared";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { AgenciesTable } from "@/components/AgenciesTable";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

/**
 * Platform admin — every agency on the platform.
 *
 * 🔴 The platform team only (`agencies.view`). An agency operator must never
 * see another agency's name or size, so this page redirects before loading
 * anything. Read-only throughout, and no money: see `lib/platform-admin.ts`.
 */
export default async function AgenciesPage() {
  const session = await getSessionUser();
  if (!platformCan(session, "agencies.view")) redirect("/");
  const scope = platformAgencyScope(session);
  const assigned = scope === "all" ? null : (scope ?? []);
  const unassigned = assigned !== null && assigned.length === 0;

  // One clock for the whole render: the table's dates are worded against it.
  const now = new Date();
  const data = await loadPlatformOverview(now, assigned);
  const t = data.totals;
  const agencyCount = data.agencies.length;

  return (
    <AgencyShell session={session} brandName={`${PRODUCT_NAME} admin`}>
      <main className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title="Agencies"
          subtitle={`${
            assigned ? "The agencies assigned to you." : "Every agency on the platform."
          } Only the ${PRODUCT_NAME} team sees this page.`}
        />

        <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Kpi
            label="Active client accounts"
            value={String(t.activeClients)}
            note={`across ${agencyCount} ${agencyCount === 1 ? "agency" : "agencies"}`}
          />
          <Kpi
            label="Clients needing attention"
            value={String(t.clientsNeedingAttention)}
            note={`across ${t.agenciesNeedingAttention} ${t.agenciesNeedingAttention === 1 ? "agency" : "agencies"}`}
            tone={t.clientsNeedingAttention > 0 ? "warning" : undefined}
          />
        </div>

        <AgenciesTable
          rows={data.agencies}
          now={now.toISOString()}
          emptyNote={unassigned ? NO_AGENCIES_ASSIGNED : undefined}
        />

        <div className="mt-6">
          <Card title="Needs attention">
            {data.attention.length === 0 ? (
              <p className="text-[13px]" style={{ color: "var(--text-muted)" }}>
                {unassigned ? NO_AGENCIES_ASSIGNED : "Nothing needs attention right now."}
              </p>
            ) : (
              <ul className="max-h-[360px] overflow-y-auto">
                {data.attention.map((a, i) => (
                  <li
                    key={`${a.agencyId}-${i}`}
                    className="py-3"
                    style={{ borderTop: i === 0 ? undefined : "1px solid var(--border)" }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                        {a.agency}
                      </span>
                      <span
                        className="tint-badge inline-flex rounded-full px-2 py-0.5 text-[10.5px] font-semibold tracking-wide uppercase"
                        style={
                          {
                            "--tint": a.tone === "critical" ? "var(--status-critical)" : "var(--status-warning)",
                          } as CSSProperties
                        }
                      >
                        {a.tone === "critical" ? "✕ " : "! "}
                        {a.label}
                      </span>
                    </div>
                    <p className="mt-1 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                      {a.detail}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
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
        <div className="mt-2 text-[12px]" style={{ color: "var(--text-muted)" }}>
          {note}
        </div>
      )}
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section
      className="rounded-[var(--radius-lg)] p-5"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
          {title}
        </h2>
      </div>
      {children}
    </section>
  );
}
