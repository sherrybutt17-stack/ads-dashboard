import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { listTickets, scopeFor, ticketCounts } from "@/lib/support";
import { NO_COUNTS } from "@/lib/support-shared";
import { getAgencySettings } from "@/lib/branding-store";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { SupportInbox } from "@/components/SupportInbox";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

/**
 * Support. One page, two audiences:
 *   - an agency operator sees the tickets their agency raised, and raises new ones;
 *   - a superadmin sees every agency's tickets (the Support inbox) and who raised each.
 * Scoping is done in `lib/support.ts`, never here.
 */
export default async function SupportPage() {
  const session = await getSessionUser();
  if (!isAgencyOperator(session) || !scopeFor(session)) redirect("/");
  const platform = isSuperadmin(session);

  const [tickets, counts, agency] = await Promise.all([
    listTickets(session),
    ticketCounts(session),
    platform ? null : getAgencySettings(session!.agencyId),
  ]);
  // "5m ago" is measured from here, so the server's render and the browser's agree.
  const now = new Date().toISOString();

  return (
    <AgencyShell session={session} brandName={platform ? `${PRODUCT_NAME} admin` : agency?.agencyName}>
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title={platform ? "Support inbox" : "Support"}
          subtitle={
            platform
              ? `Tickets from every agency · ${(counts ?? NO_COUNTS).waiting} waiting on a reply`
              : "Ask the platform team for help. Replies show up here."
          }
          action={
            platform ? undefined : (
              <Link href="/support/new" className="btn-lime">
                New ticket
              </Link>
            )
          }
        />
        <SupportInbox tickets={tickets ?? []} counts={counts ?? NO_COUNTS} now={now} platform={platform} />
      </main>
    </AgencyShell>
  );
}
