import { notFound, redirect } from "next/navigation";
import { getClientForSession } from "@/lib/clients";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { platformCan } from "@/lib/platform-roles";
import { getClientBranding } from "@/lib/branding-store";
import { askAllowedForClient } from "@/lib/ai/access";
import { openaiConfigured } from "@/lib/ai/openai";
import { readAllowance } from "@/lib/ai/ledger";
import { listAnswers, toView } from "@/lib/ai/ask/store";
import { connectedAdPlatforms } from "@/lib/dashboard/platform";
import { AD_PLATFORMS } from "@/lib/platforms";
import type { AskAllowanceView, AskAnswerView } from "@/lib/ai/ask/shared";
import { AppShell } from "@/components/AppShell";
import { ClientSideNav } from "@/components/ClientSideNav";
import { PageTitle } from "@/components/PageTitle";
import { AskPanel } from "@/components/ask/AskPanel";

export const dynamic = "force-dynamic";

/**
 * "Ask about [client]" — staff only, Growth Guild's own clients only.
 *
 * 🔴 The proxy lets a client login reach every /c/<its-slug>/* page except
 * setup, so this page refuses one itself, exactly as setup does. The API
 * behind it refuses them again.
 *
 * Outside the pilot the page is a 404, the same as a client that does not
 * exist: the gate is the client's agency (`askAllowedForClient`), so a Growth
 * Guild login opening a Reflexion client finds nothing here.
 */
export default async function AskPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect(`/c/${slug}`);

  const client = await getClientForSession(session, slug);
  if (!client) notFound();
  if (!askAllowedForClient(client)) notFound();

  // Read-only platform roles may read answers; their writes are refused anyway.
  const canAsk = !(isSuperadmin(session) && !platformCan(session, "clients.edit"));

  // "Now" for the panel's first render, so the server's HTML and the browser's
  // hydration format every "5 min ago" from the same instant.
  const renderedAt = new Date().toISOString();
  const [branding, connected] = await Promise.all([
    getClientBranding(client.id),
    connectedAdPlatforms(client.id).catch(() => null),
  ]);
  const name = branding.displayName ?? client.name;
  // With no ad account there is nothing to ask about, so no questions are
  // offered. Unknown counts as connected: the API refuses for itself, and the
  // box must not lock over a lookup that failed.
  const adAccountConnected = connected ? AD_PLATFORMS.some((p) => connected[p]) : true;

  let answers: AskAnswerView[] = [];
  let allowance: AskAllowanceView | null = null;
  let unavailable: string | null = null;
  try {
    const [a, rows] = await Promise.all([
      readAllowance(client.agencyId, client.id),
      listAnswers(client.id),
    ]);
    allowance = a;
    answers = rows.map((r) => toView(r, session?.userId ?? null));
  } catch (err) {
    // A deploy ahead of migration 0039 lands here: the page still renders.
    console.error("[ask] page data unavailable:", err);
    unavailable = "Ask isn't available right now.";
  }

  return (
    <AppShell
      nav={
        <ClientSideNav
          slug={slug}
          brandName={name}
          session={session}
          staff
          brandingEditable={branding.clientEditable}
          askHref={`/c/${slug}/ask`}
        />
      }
    >
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title={`Ask about ${name}`}
          subtitle="Questions answered from this client's figures. Pilot: Growth Guild's clients only."
        />
        <AskPanel
          slug={slug}
          clientName={name}
          initialAnswers={answers}
          initialAllowance={allowance}
          configured={openaiConfigured()}
          canAsk={canAsk}
          adAccountConnected={adAccountConnected}
          unavailable={unavailable}
          renderedAt={renderedAt}
        />
      </main>
    </AppShell>
  );
}
