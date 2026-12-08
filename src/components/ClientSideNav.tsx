import { SideNav, type NavGroup, type NavItem } from "@/components/SideNav";
import { agencyNavGroups, personNameFor, sessionRoleLabel } from "@/lib/nav-groups";
import type { SessionPayload } from "@/lib/session";

/**
 * The sidebar for one client's pages — Overview, Board, Present,
 * Connections, Branding, and the way back out. (Report is hidden; see the
 * note in the list.)
 *
 * ── Why this is not built at each call site ───────────────────────────
 *
 * It was, once, and only the Overview page had it. Connections and Branding
 * are two of the items in this very list, yet opening either of them replaced
 * the column with a back arrow — the reader was inside the navigation and
 * could no longer see it. That is the same drift `AgencyShell` was written to
 * stop on the agency side, arriving from the other direction: not four pages
 * each inventing a header, but three pages where one had a sidebar and two
 * quietly did not.
 *
 * ── The three hrefs that are not fixed ────────────────────────────────
 *
 * Board, Report and Present carry the open date range as a query string, so
 * that moving between them keeps the window the reader chose. Only the
 * Overview and Board pages HAVE an open range, so the other pages leave these
 * to their defaults and link bare — every one of them falls back to a
 * trailing 30 days when the parameters are absent, which is the same window
 * the dashboard opens on.
 *
 * Either way the highlight is computed from `match`, never from `href`:
 * `usePathname()` returns the path without the query, so an href carrying one
 * can never equal it. See `NavItem`.
 */
export async function ClientSideNav({
  slug,
  brandName,
  session,
  staff,
  brandingEditable,
  warnConnections = false,
  boardHref = `/c/${slug}/board`,
  presentHref = `/c/${slug}/present`,
  askHref,
}: {
  slug: string;
  brandName: string;
  session: SessionPayload | null;
  staff: boolean;
  brandingEditable: boolean;
  warnConnections?: boolean;
  boardHref?: string;
  reportHref?: string;
  presentHref?: string;
  /**
   * "Ask about [client]", when this page may offer it — set by the page from
   * `askAllowedForClient` and its own `staff`, never inferred here: this
   * component knows neither the client's agency nor whether the operator is
   * previewing as the client. Absent means hidden.
   */
  askHref?: string;
}) {
  const clientItems: NavItem[] = [
    { href: `/c/${slug}`, exact: true, label: "Overview" },
    // Prefix-matched, so the editor at /board/edit keeps it lit.
    { href: boardHref, match: `/c/${slug}/board`, label: "Board" },
    { href: presentHref, match: `/c/${slug}/present`, label: "Present" },
    ...(staff && askHref
      ? ([{ href: askHref, match: `/c/${slug}/ask`, label: "Ask" }] as NavItem[])
      : []),
    ...(staff
      ? ([{ href: `/c/${slug}/setup`, label: "Connections", warn: warnConnections }] as NavItem[])
      : []),
    ...(staff || brandingEditable
      ? ([{ href: `/c/${slug}/branding`, label: "Branding" }] as NavItem[])
      : []),
  ];

  /*
   * As the design draws a client's page: the agency's own destinations first,
   * in the same places as on every other page, then this client's, under its
   * name. A client login has no agency pages, so it gets its client's links and
   * the way back to its list of dashboards.
   */
  const [agencyGroups, personName] = await Promise.all([
    staff ? agencyNavGroups(session) : Promise.resolve([] as NavGroup[]),
    personNameFor(session),
  ]);
  const groups: NavGroup[] = staff
    ? [...agencyGroups, { heading: brandName, items: clientItems }]
    : [
        { heading: brandName, items: clientItems },
        { items: [{ href: "/", exact: true, label: "All clients" }] },
      ];

  return <SideNav groups={groups} personName={personName} roleLabel={sessionRoleLabel(session)} />;
}
