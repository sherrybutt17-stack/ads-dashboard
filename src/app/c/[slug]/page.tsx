import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { getClientForSession, crmConnected } from "@/lib/clients";
import { getSessionUser, canAccessSlug, isAgencyOperator } from "@/lib/auth";
import { loadDashboard } from "@/lib/metrics/dashboard";
import { refreshIfStale } from "@/lib/meta/sync";
import { refreshGoogleIfStale } from "@/lib/google/sync";
import { refreshTiktokIfStale } from "@/lib/tiktok/sync";
import type { AdPlatform } from "@/lib/metrics/queries";
import { getAdDataExtent } from "@/lib/metrics/queries";
import { outOfRangeNotice } from "@/lib/metrics/data-extent";
import {
  defaultAdPlatform,
  linkCarriesPlatform,
  offeredAdPlatforms,
  resolveAdPlatform,
} from "@/lib/platforms";
import { connectedAdPlatforms } from "@/lib/dashboard/platform";
import {
  trailingWindow,
  isValidDateKey,
  todayKey,
  MAX_RANGE_DAYS,
} from "@/lib/dates";
import { formatNumber } from "@/lib/metrics/compute";
import { carriedRange, withRange } from "@/lib/dashboard/range";
import { SyncIndicator } from "@/components/SyncIndicator";
import { DateRangePicker } from "@/components/DateRangePicker";
import { ShareReport } from "@/components/ShareReport";
import { ExportMenu } from "@/components/ExportMenu";
import { Icon } from "@/components/Icon";
import { adPipeState, crmPipeState } from "@/components/DataState";
import { getAdPipeStatus, getCrmPipeStatus } from "@/lib/metrics/pipe-status";
import { buildInsights } from "@/lib/metrics/insights";
import { accentFor } from "@/lib/branding";
import { getClientBranding } from "@/lib/branding-store";
import {
  resolveLayout,
  LAYOUT_SCHEMA_VERSION,
  SECTION_GROUPS,
  parseSectionGroup,
} from "@/lib/dashboard/registry";
import { listSummaries } from "@/lib/ai/store";
import { summariesConfigured } from "@/lib/ai/summary";
import { loadCommentaryForEditor } from "@/lib/commentary/report";
import { monthKeyForDateKey, previousMonthKey } from "@/lib/commentary/model";
import { getLayout } from "@/lib/dashboard/layout-store";
import { defaultAudience } from "@/lib/dashboard/layout-write";
import { CustomiseSections } from "@/components/CustomiseSections";
import { ClientSideNav } from "@/components/ClientSideNav";
import { DashboardTabs } from "@/components/DashboardTabs";
import {
  renderSection,
  NoWebhookBanner,
  AttributionBanner,
  OutOfRangeBanner,
  CAMPAIGN_DOTS,
  type SectionContext,
} from "@/lib/dashboard/sections";
import type { CSSProperties } from "react";

export const dynamic = "force-dynamic";

export default async function ClientDashboard({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  /*
   * Scoped read, then the grant check. `getClientForSession` already applies
   * both the tenant and — for a client-role login — the slug grant, so a
   * client belonging to another agency is `null` here and renders the same
   * 404 as one that does not exist. `canAccessSlug` below is kept as the
   * redirect-to-home behaviour for a signed-in user hitting a slug they do
   * not hold, which is a nicer landing than a bare not-found.
   */
  const client = await getClientForSession(await getSessionUser(), slug);
  if (!client) notFound();

  // Defence in depth behind the proxy: a client user may only see their own
  // dashboards. `staff` also drives whether the admin chrome (Setup) renders.
  const session = await getSessionUser();
  if (!canAccessSlug(session, slug)) redirect("/");
  const operator = isAgencyOperator(session);
  /*
   * "Preview as client", from the Sections drawer: an agency login sees this
   * page as the client's login would — the client's own layout, and none of
   * the agency's chrome or staff-only sections. It can only take things away,
   * never add any, so a client sending `?view=client` changes nothing.
   */
  const previewAsClient = operator && sp.view === "client";
  const staff = operator && !previewAsClient;

  /*
   * Stale-while-revalidate: if the last ad-platform sync is older than 15
   * minutes, refresh today's data in the background. Never blocks the render —
   * the page serves what is cached and picks up the new figures on next load.
   *
   * Scheduled with `after()`, not a bare floating promise. A detached promise
   * only survives while the invocation does, and a serverless function may be
   * frozen the moment its response is flushed — so the Meta fetch would be cut
   * off mid-flight, leaving a `sync_runs` row stuck in `running` until the
   * reaper flipped it to `failed`. That manufactured a failure for a pipe that
   * was working, on the surface whose whole job is to make real failures
   * legible. `after()` keeps the invocation alive until this settles.
   */
  after(async () => {
    await Promise.allSettled([
      refreshIfStale(client),
      refreshGoogleIfStale(client),
      /*
       * TikTok has no VERCEL cron — both Hobby slots are spent on Meta and
       * Google — but it is not without one: `/api/cron/tiktok-sync` re-pulls
       * the trailing 28 days from the 3-hourly GitHub Actions schedule in
       * `.github/workflows/reconcile.yml`, and that workflow is its ONLY
       * reconciliation. This path is the other half, as for the two above: it
       * re-pulls today and nothing else, keeping the current day warm between
       * those runs. Neither replaces the other — see `refreshTiktokIfStale`.
       */
      refreshTiktokIfStale(client),
    ]);
  });

  // Range comes straight from the URL (the picker markets links as shareable), so
  // validate before it reaches the date math / SQL — junk like ?start=foo or
  // ?days=1e11 would otherwise build an Invalid Date and 500 the whole dashboard.
  const days = sp.days ? Number(sp.days) : 30;
  const safeDays =
    Number.isFinite(days) && days > 0
      ? Math.min(Math.floor(days), MAX_RANGE_DAYS)
      : 30;
  const hasValidRange =
    isValidDateKey(sp.start) &&
    isValidDateKey(sp.end) &&
    (sp.start as string) <= (sp.end as string);
  const range = hasValidRange
    ? { startKey: sp.start as string, endKey: sp.end as string }
    : (() => {
        // Presets end YESTERDAY: today is partial, and a part-day measured against
        // a previous period of full days showed a fake drop every morning.
        const w = trailingWindow(safeDays, client.timezone);
        return { startKey: w.startKey, endKey: w.endKey };
      })();

  /*
   * The month the commentary panel opens on: the one the selected range ENDS
   * in, so a monthly report and its commentary line up without a second
   * control. The panel carries its own picker for every other case, because
   * commentary is monthly and a 30-day window is not a month.
   */
  const commentaryMonth = monthKeyForDateKey(range.endKey);

  /*
   * 🔴 The layout is fetched BEFORE the dashboard, not alongside it.
   *
   * That costs one serial round trip on a small indexed row, and it buys the
   * right to skip up to eleven of the dashboard's queries — including the two
   * twelve-month cohort loops and the duplicate scan. Until this was split,
   * hiding a section saved nothing at all: `loadDashboard` was a single
   * unconditional `Promise.all` and the customise drawer only changed what was
   * rendered from data that had already been paid for.
   *
   * It resolves to code defaults on any failure, so a client whose layout row
   * cannot be read gets the whole dashboard rather than an error.
   *
   * 🔴 Which platforms the client has rides the same round trip, for the same
   * reason: the dashboard is loaded for ONE platform, and which one depends on
   * them. Without `?platform=` the page opens on the first platform the client
   * actually runs. It used to open on Meta unconditionally, so a client running
   * TikTok alone landed on "Meta isn't connected" with its only live data
   * behind a toggle — and was reported as the dashboard not showing TikTok.
   * Run in parallel with the layout read, it adds no serial step.
   */
  const [storedLayout, connected] = await Promise.all([
    getLayout(client.id, previewAsClient ? "client" : defaultAudience(session)),
    connectedAdPlatforms(client.id),
  ]);
  /*
   * An explicit `?platform=` wins, even for a platform with no account, so
   * every link already printed keeps opening the view it was made on.
   * `opensOn` is where this client lands with no parameter at all, which the
   * links below need in order to know when they may leave the platform off.
   */
  const platform: AdPlatform = resolveAdPlatform(sp.platform, connected);
  const opensOn = defaultAdPlatform(connected);

  /*
   * Which sections render, in what order.
   *
   * `resolveLayout` is total by construction: a malformed row, a row written by
   * a newer deploy, or a row naming a section that no longer exists all fall
   * back to the registry order rather than throwing. A dashboard full of real
   * numbers must not go down over a display preference. It returns only the
   * VISIBLE sections, so the id set below is simply its contents.
   *
   * Scoped by AUDIENCE, which is the isolation mechanism rather than a nicety:
   * with one row per client, a client hiding the campaign table would blind the
   * agency on the same page, and the agency would have no way to tell a hidden
   * section from a broken one.
   */
  const sections = resolveLayout(
    {
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      sections: storedLayout.sections.map((x) => ({
        id: x.def.id,
        visible: x.visible,
      })),
    },
    // Staff-only sections are absent from a client's registry entirely, so this
    // flag is what decides whether they exist for this render at all.
    { staff },
  );

  /*
   * Which tab is open, and therefore which sections render.
   *
   * 🔴 `required` sections render on EVERY tab, not just their own. The lead
   * filter note and the headline numbers are how a reader knows WHICH leads the
   * figures on screen describe — a reader looking at the Ads tab needs that as
   * much as one on Overview, and a tab that quietly omitted it would be the
   * same silent omission the customise drawer already refuses to allow.
   *
   * The filter runs BEFORE `visibleSections` is built, so it feeds selective
   * loading: opening one tab issues one tab's queries. That is the difference
   * between the 4–6 second loads this page had and something that feels
   * immediate.
   */
  const activeGroup = parseSectionGroup(sp.tab);
  const tabSections = sections.filter(
    (s) => s.group === activeGroup || s.required,
  );

  /*
   * Which tabs to offer: only those with something on them. A client with no
   * Google or TikTok account and no written summaries should not be given an
   * empty tab to click, and `resolveLayout` has already dropped anything hidden
   * or staff-only.
   */
  const availableGroups = SECTION_GROUPS.filter((g) =>
    sections.some((s) => s.group === g.id && !s.required),
  );

  const visibleSections = new Set(tabSections.map((d) => d.id));

  const [
    data,
    adPipe,
    branding,
    summaries,
    commentary,
    adExtent,
  ] = await Promise.all([
      loadDashboard(client, { ...range, sections: visibleSections }, platform),
      // Two indexed queries, run alongside the dashboard rather than after it, so
      // every empty region below can say WHY it is empty instead of rendering the
      // same dashed box for "paused", "unreachable" and "never connected".
      getAdPipeStatus(client, platform),
      /*
       * Resolved on EVERY render, never snapshotted. That is the fix for the
       * behaviour this category is most complained about for: a theme change that
       * applies only to reports created afterwards, leaving every existing one
       * showing the old logo forever.
       */
      getClientBranding(client.id),
      /*
       * Written summaries, staff only. A client render skips the query entirely
       * rather than fetching rows it will never be allowed to show — the section
       * is not in a client's registry, so there is nothing to render them into.
       */
      staff
        ? listSummaries({
            clientId: client.id,
            platform,
            rangeStart: range.startKey,
            rangeEnd: range.endKey,
          }).then((r) => ({ ...r, configured: summariesConfigured() }))
        : Promise.resolve(null),
      /*
       * Monthly commentary, staff only — same reasoning as the summaries above.
       * `loadCommentaryForEditor` swallows a missing table into `error`, so a
       * deploy ahead of its migration costs this panel and nothing else.
       */
      staff
        ? loadCommentaryForEditor(client, platform, commentaryMonth)
        : Promise.resolve(null),
      /*
       * One MIN/MAX over an indexed date column, so it costs nothing and runs
       * on every load rather than only when the range turns up empty — which
       * would mean a second round trip at exactly the moment the page has
       * nothing to show.
       */
      getAdDataExtent(client.id, platform),
    ]);
  const crmPipe = getCrmPipeStatus(client);
  const { current, daily } = data;
  const currency = data.client.currency;
  const PLATFORM_LABEL = {
    meta: "Meta",
    google: "Google",
    tiktok: "TikTok",
  } as const;
  const spendLabel = PLATFORM_LABEL[platform];
  /*
   * Only the platforms actually connected, plus the one on screen. A client
   * running one platform keeps the single un-switched dashboard — the toggle
   * appears only with two entries — and a tab for a platform with no account
   * behind it would render an empty view that looks like a broken pipe rather
   * than an absent one.
   *
   * 🔴 That now includes Meta, which used to be listed for everyone. A client
   * running TikTok alone was given a Facebook tab that could only ever say
   * "not connected"; Meta is offered now only when the client has it, or has
   * nothing at all. See `offeredAdPlatforms`.
   */
  const platforms = offeredAdPlatforms(platform, connected);

  /*
   * Resolved once, so the trend chart, the campaign table and the heatmap cannot
   * tell three different stories about the same pipe. Null means the pipe is
   * healthy and an empty panel is free to mean what it looks like.
   */
  const adState = adPipeState(adPipe, { staff, slug });
  /*
   * Only when the pipe itself is healthy. If Meta is unreachable or still
   * backfilling, THAT is the reason the range is empty, and offering to jump to
   * a different date range would send someone chasing a range problem while the
   * connection is the thing that is actually broken.
   */
  const outOfRange = adState ? null : outOfRangeNotice(range, adExtent);
  const crmState = (emptyPanel: boolean) =>
    crmPipeState(crmPipe, { staff, slug, emptyPanel });

  /*
   * What the KPI deltas are measured against, named on every tile.
   *
   * `daily` is one entry per day of the selected range, so its length IS the
   * window size — and the previous window is built from the same length, which
   * is what makes "previous 30 days" a statement of fact rather than a label.
   */
  const rangeDays = data.daily.length;
  const basis = rangeDays === 1 ? "previous day" : `previous ${rangeDays} days`;

  /*
   * The report shows the SAME period the dashboard is showing, explicitly —
   * always as start/end rather than as `days`, so a report opened tomorrow from
   * a link someone kept still covers the days it covered when it was generated.
   * A trailing-window parameter would quietly slide.
   *
   * The platform likewise, and for the same reason: it is left off only for
   * Meta on a client that opens on Meta (`linkCarriesPlatform`), so a client
   * with Meta gets exactly the links it always had, and a kept link to anyone
   * else's report still opens the platform it was made on after they connect
   * another.
   */
  // The board covers every platform at once, so it carries the range only —
  // as the picker wrote it, so a preset is still lit when the board opens.
  const boardHref = withRange(`/c/${slug}/board`, carriedRange(sp));
  const platformParam = linkCarriesPlatform(platform, opensOn) ? `&platform=${platform}` : "";
  const reportHref = `/c/${slug}/report?start=${range.startKey}&end=${range.endKey}${platformParam}`;
  /*
   * Meeting mode, on the same explicit period and for the same reason: a deck
   * opened from a kept link must cover the days it covered when it was built.
   */
  const presentHref = `/c/${slug}/present?start=${range.startKey}&end=${range.endKey}${platformParam}`;

  /*
   * One href builder for both the platform toggle and the tabs.
   *
   * Each carries the OTHER's current value, so switching platform keeps you on
   * the tab you were reading and switching tab keeps the platform — along with
   * the date range, which the picker advertises as shareable.
   *
   * 🔴 The platform goes through `linkCarriesPlatform`, not `!== "meta"`.
   * That comparison was the same thing while every client opened on Meta. It
   * is not for a client without Meta: their Facebook button would have printed
   * a bare URL, a bare URL now opens their own platform — and the button would
   * have reloaded the page it was meant to leave.
   */
  const hrefWith = (over: { platform?: AdPlatform; tab?: string; preview?: boolean }) => {
    const params = new URLSearchParams();
    if (sp.days) params.set("days", String(sp.days));
    if (sp.start) params.set("start", sp.start);
    if (sp.end) params.set("end", sp.end);
    const p = over.platform ?? platform;
    if (linkCarriesPlatform(p, opensOn)) params.set("platform", p);
    const t = over.tab ?? activeGroup;
    if (t !== "overview") params.set("tab", t);
    // A preview stays a preview while its tabs and platforms are clicked.
    if (over.preview ?? previewAsClient) params.set("view", "client");
    const qs = params.toString();
    return qs ? `/c/${slug}?${qs}` : `/c/${slug}`;
  };
  const platformHref = (p: AdPlatform) => hrefWith({ platform: p });

  // Shared campaign identity (color + name), keyed by Meta campaign id, so the
  // same campaign reads identically in the explorer and the campaign table.
  const campaignIds = Array.from(
    new Set([
      ...data.campaigns
        .map((c) => c.campaignId)
        .filter((x): x is string => Boolean(x)),
      ...data.leads
        .map((l) => l.campaignId)
        .filter((x): x is string => Boolean(x)),
    ]),
  ).sort();
  const campaignColors: Record<string, string> = {};
  campaignIds.forEach((id, i) => {
    campaignColors[id] = CAMPAIGN_DOTS[i % CAMPAIGN_DOTS.length];
  });
  const campaignNames: Record<string, string> = {};
  for (const c of data.campaigns) {
    if (c.campaignId) campaignNames[c.campaignId] = c.campaignName;
  }

  const sparkSpend = daily.map((d) => d.ads.spend);
  const sparkLeads = daily.map((d) => d.funnel.new_lead);
  const sparkAppts = daily.map((d) => d.funnel.appointment_booked);
  const sparkWon = daily.map((d) => d.funnel.closed_won);

  /*
   * Revenue reporting has three states, and collapsing them is the failure mode.
   *
   *   deals closed, none valued  → we do not know. Dash, and say why.
   *   deals closed, some valued  → report it, but say the coverage out loud so
   *                                nobody reads a partial figure as the total.
   *   nothing closed             → a real zero, shown as a real zero.
   *
   * The middle case is live: verified 2026-08-12, 43 of 64 closed-won
   * opportunities carry a value and none created since March does.
   */
  const wonOpps = current.revenue?.wonOpps ?? 0;
  const wonWithValue = current.revenue?.wonWithValue ?? 0;
  const valuesMissing = wonOpps > 0 && wonWithValue === 0;
  // A client counted by tags has no deal values at all (see getRevenue).
  const revenueFootnote = client.crmMappingMode === "tags"
    ? "Not tracked: leads are counted by tags"
    : valuesMissing
      ? `${formatNumber(wonOpps)} closed, no deal value set`
      : wonWithValue > 0 && wonWithValue < wonOpps
        ? `${formatNumber(wonWithValue)} of ${formatNumber(wonOpps)} deals valued`
        : undefined;

  // Per-client accent + the "what changed" headline. The accent is scoped to the
  // dashboard subtree via CSS vars, so this client's data-identity (hero glow,
  // mark, heatmap, insight eyebrow) reads in their colour without touching the
  // fixed brand blue of the action buttons.
  // The client's own colour when they have one, otherwise the generated accent
  // — byte-identical to before for every client who has not set one.
  const accent = accentFor(client.id, branding);
  const brandName = branding.displayName ?? data.client.name;
  const insights = buildInsights(data);
  const accentVars = {
    "--accent": accent.color,
    "--accent-glow": accent.glow,
  } as CSSProperties;

  const sectionCtx: SectionContext = {
    data,
    client,
    platform,
    slug,
    staff,
    currency,
    spendLabel,
    basis,
    insights,
    campaignColors,
    campaignNames,
    adState,
    crmState,
    hasCrm: crmConnected(client),
    sparkSpend,
    sparkLeads,
    sparkAppts,
    sparkWon,
    valuesMissing,
    revenueFootnote,
    summaries: summaries ?? undefined,
    commentary: commentary
      ? {
          ...commentary,
          /*
           * Six months back plus this one. Long enough to fix a past month or
           * read what was promised two quarters ago, short enough that the
           * picker stays one row. Built here rather than queried because a
           * month with nothing written in it is still a month somebody may want
           * to write into — a list of months that HAVE commentary would hide
           * exactly the ones that need it.
           */
          months: Array.from({ length: 6 }).reduce<string[]>(
            (acc) => [...acc, previousMonthKey(acc[acc.length - 1])],
            [commentaryMonth],
          ),
        }
      : undefined,
  };

  return (
    /*
     * The page canvas and the frame that floats on it.
     *
     * The padding is the design: a flat grey ground showing on all four sides
     * is what lets the frame read as a single rounded object rather than as a
     * background colour. It collapses to nothing below `lg`, where 20px of
     * margin plus a 32px radius would eat the usable width of a phone — see
     * `.app-frame`, which drops its radius and shadow at the same breakpoint.
     *
     * At the same breakpoint the sidebar turns from a labelled column on the
     * left into a horizontal bar above the frame, which is why this is a
     * `flex-col` that becomes a `flex-row`.
     */
    <div
      className="flex min-h-full flex-1 flex-col gap-3 lg:flex-row lg:gap-5 lg:p-5"
      style={accentVars}
    >
      <ClientSideNav
        slug={slug}
        brandName={brandName}
        session={session}
        staff={staff}
        brandingEditable={branding.clientEditable}
        /*
         * 🔴 The dot fires on the two conditions that mean a pipe is actually
         * down, not merely quiet: the CRM has never delivered a webhook, or the
         * ad platform is unreachable. "Paused" is deliberately excluded — an
         * account with no spend is a business decision, and flagging it would
         * train the operator to ignore the one indicator that matters.
         */
        warnConnections={
          !data.client.firstWebhookAt ||
          adPipe.state === "unreachable" ||
          adPipe.state === "stale"
        }
        boardHref={boardHref}
        reportHref={reportHref}
        presentHref={presentHref}
      />

      <div className="app-frame flex min-w-0 flex-1 flex-col">
        {previewAsClient && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-4 py-2 text-[12.5px] sm:px-6"
            style={{
              background: "var(--surface-2)",
              borderColor: "var(--border)",
              color: "var(--text-secondary)",
            }}
          >
            <span>
              You&rsquo;re previewing this dashboard as your client sees it: their sections, and none
              of your agency&rsquo;s tools.
            </span>
            <Link
              href={hrefWith({ preview: false })}
              className="font-medium underline underline-offset-2"
              style={{ color: "var(--text-primary)" }}
            >
              Back to your view
            </Link>
          </div>
        )}
        {/*
          `.glass-bar` carries what four inline declarations used to: the
          translucent ground, the blur, the bottom hairline and a lit top edge.

          It is mixed from the FRAME's ground (`--surface-app`), not the page's
          — the header sits inside the frame, and blurring the page colour over
          it left a visibly cooler band across the top of an otherwise uniform
          sheet. See the glass block in globals.css.

          🔴 No `border-b` here. `.glass-bar` owns its bottom edge, and
          globals.css is unlayered while Tailwind's utilities are in
          `@layer utilities` — so the class would win over the utility anyway
          and the two would only ever disagree.
        */}
        <header className="glass-bar sticky top-0 z-10">
          <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-3 px-4 py-3.5 sm:px-6">
            {/*
              `basis-[15rem]`, not a bare `flex-1`.
              
              🔴 `flex-1` is `flex: 1 1 0%` — a ZERO basis, so this block only
              ever receives space the controls opposite it did not want. The
              controls are one flex item that wraps internally, so it never
              yields the line; it just grows. Connecting a second ad platform
              added the Facebook/TikTok toggle to that row and pushed it over,
              and the client name — the one thing on screen identifying whose
              dashboard this is — collapsed to "Eb..". The header still looked
              deliberate, which is why it reads as a rendering fault rather than
              a layout one.
              
              A real basis makes the two items unable to share a line once the
              controls grow, so the parent's `flex-wrap` does its job and drops
              them to a second row with the name intact.
            */}
            <div className="flex min-w-0 flex-1 basis-[15rem] items-center gap-3">
              {branding.hasLogo ? (
                /*
                 * The client's own mark, at the client's own dashboard.
                 *
                 * eslint-disable below for the same reason as the creative grid:
                 * this is a per-tenant, access-controlled route whose bytes change
                 * on upload, so `next/image` would need a remotePatterns entry for
                 * our own origin and would cache across a replacement.
                 */
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={`/api/c/${slug}/branding/logo?v=${branding.logoVersion}`}
                  alt={brandName}
                  className="h-9 w-auto max-w-[160px] shrink-0 object-contain"
                />
              ) : (
                <div
                  aria-hidden="true"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] text-[15px] font-bold text-white"
                  style={{
                    background:
                      "linear-gradient(135deg, var(--accent) 0%, color-mix(in srgb, var(--accent) 50%, #0d1b30) 100%)",
                    boxShadow:
                      "0 2px 10px -2px color-mix(in srgb, var(--accent) 55%, transparent), inset 0 1px 0 rgba(255,255,255,0.25)",
                  }}
                >
                  {brandName.trim().charAt(0).toUpperCase() || "•"}
                </div>
              )}
              <div className="min-w-0">
                <Link
                  href="/"
                  title="Back to all clients"
                  className="mb-1 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors hover:opacity-80"
                  style={{
                    color: "var(--text-secondary)",
                    borderColor: "var(--border-strong)",
                    background: "var(--surface-2)",
                  }}
                >
                  <Icon name="arrowLeft" size={12} /> All clients
                </Link>
                {/*
                  Freshness sits beside the name it describes. On the controls
                  side it wrapped onto a line of its own above the picker, and
                  the header read as a ragged staircase of three rows.
                */}
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <h1
                    className="min-w-0 truncate text-[17px] leading-tight font-semibold"
                    style={{
                      color: "var(--text-primary)",
                      letterSpacing: "-0.012em",
                    }}
                  >
                    {brandName}
                  </h1>
                  <SyncIndicator syncedAt={data.client.lastSyncedAt} />
                </div>
              </div>
            </div>

            {/*
              🔴 Sized to its content (`flex: 0 1 auto`), NOT `flex-1`.

              As `flex-1` this block had a zero basis and split the spare width
              evenly with the name block, so on a laptop the controls were
              squeezed into about a third of the header and wrapped into two or
              three rows. The header grew to their height and the client name
              sat centred in it, leaving a band of empty space above the tabs.

              Now the controls take the width they need and stay on one line
              beside the name. When the two cannot share a line, the parent's
              `flex-wrap` drops the controls to a line of their own, and inside
              it the two groups (what you are looking at · what you can do with
              it) break as whole groups, both flush right, never mid-group.
            */}
            <div className="flex max-w-full min-w-0 flex-[0_1_auto] flex-wrap items-center justify-end gap-2">
              <div className="flex flex-wrap items-center justify-end gap-2">
              {platforms.length > 1 && (
                <div
                  role="group"
                  aria-label="Ad platform"
                  className="inline-flex items-center rounded-[var(--radius-sm)] border p-0.5"
                  style={{
                    borderColor: "var(--border-strong)",
                    background: "var(--surface-2)",
                  }}
                >
                  {platforms.map((p) => {
                    const active = platform === p;
                    return (
                      <Link
                        key={p}
                        href={platformHref(p)}
                        aria-current={active ? "page" : undefined}
                        className="rounded-[var(--radius-xs)] px-3 py-1.5 text-[13px] font-medium transition-colors"
                        style={{
                          background: active
                            ? "var(--surface-1)"
                            : "transparent",
                          color: active
                            ? "var(--text-primary)"
                            : "var(--text-muted)",
                          boxShadow: active
                            ? "0 1px 2px rgba(0,0,0,0.08)"
                            : "none",
                        }}
                      >
                        {/* "Facebook" rather than "Meta" on the tab, because
                          that is what the client calls the ads they are buying. */}
                        {p === "meta" ? "Facebook" : PLATFORM_LABEL[p]}
                      </Link>
                    );
                  })}
                </div>
              )}
              <DateRangePicker currentLabel={data.range.label} />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
              {/*
                Not in a preview: an agency login saving from a client-mode
                drawer would write its OWN layout (the server's default audience
                for an operator), not the client's it was looking at.
              */}
              {!previewAsClient && (
              <CustomiseSections
                slug={slug}
                staff={staff}
                locked={storedLayout.locked}
                initialUpdatedAt={storedLayout.updatedAt?.toISOString() ?? null}
                initial={storedLayout.sections.map((s) => ({
                  id: s.def.id,
                  label: s.def.label,
                  description: s.def.description,
                  cadence: s.def.cadence,
                  required: Boolean(s.def.required),
                  visible: s.visible,
                  isNew: s.isNew,
                }))}
              />
              )}
              {/*
              Share and Export stay in the header while Report and Present moved
              to the sidebar, which looks inconsistent until you read it as the
              split the whole layout is built on: these two ACT on the selected
              range — a share link freezes it, an export writes it to a file — so
              they belong beside the picker that sets it. Report and Present only
              navigate to another view of the same thing.
            */}
              {staff && (
                <ShareReport
                  clientId={client.id}
                  slug={slug}
                  rangeStart={range.startKey}
                  rangeEnd={range.endKey}
                  platform={platform}
                  platforms={platforms}
                  today={todayKey(client.timezone)}
                />
              )}
              {/*
              Shown to clients too — they can take their own numbers away.
              `staff` is passed rather than gating the whole menu, because the
              difference is per-dataset: the lead list carries people's names
              and stays with the agency. The route refuses it regardless; this
              only keeps a client from clicking something that answers 403.
            */}
              <ExportMenu
                slug={slug}
                start={range.startKey}
                end={range.endKey}
                platform={platform}
                platforms={platforms}
                today={todayKey(client.timezone)}
                staff={staff}
              />
              {/*
              Sign out and the theme switch used to sit here, because the
              sidebar beside this frame was `lg:` and up and signing out is not
              a desktop privilege. The sidebar now lies down into a bar below
              `lg` and carries both at every width, so keeping a second copy
              here would put two Sign out buttons on the same phone screen.
            */}
              </div>
            </div>
          </div>
          {/*
          The section switcher.

          Inside the header rather than at the top of <main> on purpose: the
          entrance stagger targets `main > *:nth-child(n)`, so a nav element
          there would take a section's animation slot and push every section one
          step later.

          The mobile-only duplicate links that used to ride this row — Report,
          Present, Connections, Branding — are gone, and deliberately so: the
          sidebar renders as a horizontal bar with visible labels below `lg`,
          so those destinations are reachable on a phone from the one place they
          live. Two lists of the same links is how they drift apart.
        */}
          {availableGroups.length > 1 && (
            <div className="px-4 pb-3 sm:px-6">
              {/*
                The hrefs are resolved HERE and handed over as strings. See
                `NavGroup.href`: passing `hrefWith` itself is a runtime-only
                failure that leaves the tab bar missing and the page at 200.
              */}
              <DashboardTabs
                groups={availableGroups.map((g) => ({
                  ...g,
                  href: hrefWith({ tab: g.id }),
                }))}
                activeGroup={activeGroup}
              />
            </div>
          )}
        </header>

        {/*
          🔴 `w-full min-w-0`, like every other page's <main>. The frame is a
          flex column and `mx-auto` turns off stretch, so without a width this
          column sizes to its widest content — the Reports tab's moving-averages
          table is ~1400px — and pushes past the frame, which clips the right
          side of the KPI cards instead of letting the table scroll in its box.
        */}
        <main className="mx-auto flex w-full min-w-0 max-w-[1400px] flex-col gap-6 px-4 py-7 sm:px-6">
          {/* Diagnostic banners are operator concerns and link to Setup, which a
            client can't reach — staff only. They sit outside the section
            registry deliberately: "your webhook is dead" is not something a
            layout should ever be able to hide. */}
          {staff && !data.client.firstWebhookAt && (
            <NoWebhookBanner slug={slug} />
          )}
          {/* Without a CRM there are no leads to qualify, and the banner above
              already names what is missing; this one would blame the ads. */}
          {staff && data.attributionGap && sectionCtx.hasCrm && (
            <AttributionBanner slug={slug} platform={platform} />
          )}
          {/* Not staff-gated: a client looking at their own dormant account
              deserves the same explanation, and the link only moves the date
              range — it reaches nothing they cannot already see. */}
          {outOfRange && (
            <OutOfRangeBanner
              slug={slug}
              platform={platform}
              notice={outOfRange}
            />
          )}

          {/*
          The page body, from the registry.

          ONE wrapper per section, never one around the map. The entrance
          stagger in globals.css targets `main > *:nth-child(n)`, so a single
          intervening div would collapse every section onto one delay — but a
          div per section keeps the child indices 1:1 with the sections and the
          stagger intact. The wrapper is a bare flex item, exactly as the card
          it replaces was, so it changes no layout.

          It exists to carry the section's hue down to the card as inherited
          custom properties. Passing colour through CSS variables rather than
          props is what keeps this to one edit: the heading reads
          `var(--section-ink, var(--text-primary))`, so a component outside a
          band — a settings form, a modal — resolves the fallback and is
          untouched.
        */}
          {tabSections.map((s) => (
            <div
              key={s.id}
              className="section-band"
              style={
                {
                  "--section-band": `var(--series-${s.hue})`,
                  "--section-ink": `var(--series-${s.hue}-ink)`,
                  /*
                   * The wash across the top of the card. Mixed from the MARK
                   * value, not the ink: the ink is darkened for contrast as
                   * text, and a tint mixed from it reads muddy rather than
                   * coloured.
                   *
                   * 6% because this sits behind body copy. Measured on the
                   * darkest of the seven (`--series-7`, indigo) against
                   * `--surface-1`: at 6% the card ground moves far enough to be
                   * seen and not far enough to cost the text any contrast — it
                   * is still a near-white in light mode and a near-black in
                   * dark. Raising it is how you get a section nobody can read.
                   */
                  "--section-tint": `color-mix(in srgb, var(--series-${s.hue}) 6%, transparent)`,
                } as CSSProperties
              }
            >
              {renderSection(s.id, sectionCtx)}
            </div>
          ))}

          <footer
            className="flex flex-wrap gap-x-4 gap-y-1 py-4 text-xs"
            style={{ color: "var(--text-muted)" }}
          >
            <span>Timezone: {data.client.timezone}</span>
            <span>
              {spendLabel} last synced:{" "}
              {data.client.lastSyncedAt
                ? new Date(data.client.lastSyncedAt).toLocaleString("en-US", {
                    timeZone: data.client.timezone,
                  })
                : "never"}
            </span>
            {/*
            Only when the selected range actually contains rows Meta may still
            restate. This used to print on every Meta view regardless — including
            ranges made entirely of settled data — so it carried no information
            and taught the reader to skip it. Now its presence is the signal.
          */}
            {data.provisional.provisionalRows > 0 && (
              <span>
                {data.provisional.since
                  ? `Figures from ${data.provisional.since} onward are provisional`
                  : "Some figures in this range are provisional"}{" "}
                — Meta restates spend and conversions for up to 28 days as
                attribution windows fill.
              </span>
            )}
          </footer>
        </main>
      </div>
    </div>
  );
}
