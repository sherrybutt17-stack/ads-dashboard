import { BOOTSTRAP_AGENCY_ID } from "@/db/schema";

/**
 * Who may use "Ask about [client]".
 *
 * 🔴 A pilot on Growth Guild's OWN clients, and nobody else's: not Reflexion
 * Digital, not any other agency, not a Verispend sign-up. The owner's words:
 * the testing is on our own agency only.
 *
 * Three decisions in this one line, each deliberate:
 *
 * **Keyed on the CLIENT's agency, never the signed-in person's.** Growth
 * Guild's team sign in as platform logins, and a platform login opens every
 * agency's clients — Reflexion's included — while its session still says
 * "Growth Guild". A check on the session would switch Ask on for Reflexion's
 * clients the moment one of the team opened them.
 *
 * **An allowlist of one id, not a setting.** It is the same rule as
 * `mayUseSharedCredential`: fixed data that a database edit cannot widen.
 * Opening Ask to Scale-plan agencies later is a code change made on purpose,
 * with the plan check beside it — not a flag someone flips.
 *
 * **Not "no billing row means allowed".** Growth Guild and Reflexion both have
 * no `agency_billing` row; any rule built on that would let Reflexion in.
 *
 * The page, the menu link and the API all ask this one function, so the rule
 * cannot drift between them.
 */
export function askAllowedForAgency(agencyId: string | null | undefined): boolean {
  return agencyId === BOOTSTRAP_AGENCY_ID;
}

export function askAllowedForClient(client: { agencyId: string | null | undefined }): boolean {
  return askAllowedForAgency(client.agencyId);
}
