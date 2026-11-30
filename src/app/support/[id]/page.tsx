import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { getTicket, mayAct } from "@/lib/support";
import { getAgencySettings } from "@/lib/branding-store";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { TicketThread } from "@/components/TicketThread";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

/** One ticket's conversation. Another agency's ticket id is a 404 — `getTicket` scopes it. */
export default async function TicketPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect("/");
  const platform = isSuperadmin(session);
  const { id } = await params;

  const [data, agency] = await Promise.all([
    getTicket(session, id),
    platform ? null : getAgencySettings(session!.agencyId),
  ]);
  if (!data) notFound();
  // "5m ago" is measured from here, so the server's render and the browser's agree.
  const now = new Date().toISOString();

  return (
    <AgencyShell session={session} brandName={platform ? `${PRODUCT_NAME} admin` : agency?.agencyName}>
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <Link href="/support" className="mb-3 inline-block text-[13px]" style={{ color: "var(--text-secondary)" }}>
          ← {platform ? "Support inbox" : "All tickets"}
        </Link>
        <PageTitle
          title={data.ticket.subject}
          subtitle={`#${data.ticket.number}${platform ? ` · ${data.ticket.agencyName}` : ""}`}
        />
        <TicketThread
          ticket={data.ticket}
          messages={data.messages}
          now={now}
          platform={platform}
          canAct={mayAct(session)}
        />
      </main>
    </AgencyShell>
  );
}
