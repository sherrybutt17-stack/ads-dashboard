import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { clientOptionsFor } from "@/lib/support";
import { getAgencySettings } from "@/lib/branding-store";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { NewTicketForm } from "@/components/NewTicketForm";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

/** Raise a ticket. Agencies only: the platform team answers tickets, it doesn't raise them. */
export default async function NewTicketPage() {
  const session = await getSessionUser();
  if (!isAgencyOperator(session) || isSuperadmin(session)) redirect("/support");

  const [clientOptions, agency] = await Promise.all([
    clientOptionsFor(session),
    getAgencySettings(session!.agencyId),
  ]);

  return (
    <AgencyShell session={session} brandName={agency.agencyName}>
      <main className="mx-auto w-full max-w-[820px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <Link href="/support" className="mb-3 inline-block text-[13px]" style={{ color: "var(--text-secondary)" }}>
          ← All tickets
        </Link>
        <PageTitle
          title="New ticket"
          subtitle={`We email the ${PRODUCT_NAME} team as soon as you send it. You get an email when they reply.`}
        />
        <NewTicketForm clients={clientOptions} />
      </main>
    </AgencyShell>
  );
}
