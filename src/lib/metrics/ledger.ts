import { sql, type SQL } from "drizzle-orm";
import type { DateWindow } from "@/lib/dates";
import { CANONICAL_STAGES, STAGE_LABELS } from "@/lib/stages";

/**
 * The funnel ledger, as every metric must read it.
 *
 * A client's funnel comes from ONE of two sets of rows in `stage_transitions`,
 * chosen by `clients.crm_mapping_mode`:
 *
 *   pipeline  GoHighLevel stage moves — every source except `tag`
 *   tags      rows built from the contact's tags — source `tag`, each hung on
 *             the lead's stand-in opportunity (`opportunities.from_tags`)
 *
 * Both sets are kept for every tags-mode client: GoHighLevel keeps sending stage
 * moves, and they keep being recorded, so switching a client back to pipeline
 * gives its old numbers back exactly. Reading BOTH would count a person twice —
 * once per card and once per tag — so every read goes through these two
 * relations instead of the bare tables. A query that names `stage_transitions`
 * or `opportunities` directly sees the wrong rows for a tags-mode client.
 *
 * Written as subqueries rather than views so nothing but a column has to exist
 * in the database for them to work, and so the PGlite harness needs no view.
 * Postgres flattens a plain subquery into the query around it, so the client
 * filter outside still reaches the indexes.
 *
 * Enums are compared as TEXT on purpose: naming an enum label the database
 * does not have yet rejects the whole statement, and these run on every page.
 * The join is LEFT, with a missing client read as pipeline, so a row is never
 * dropped for want of its client — the foreign key makes that impossible in
 * production, and the test harness inserts ledger rows without clients.
 *
 * ── Shared sub-accounts ────────────────────────────────────────────────
 *
 * A client that shares a GoHighLevel sub-account (`src/lib/ghl/share.ts`)
 * holds a FULL copy of it, and only the people the split gives it count:
 * `share_counted` is true on its copy of them and false on the rest. Every
 * relation here drops the false rows. NULL — every client that doesn't share —
 * reads as counted, so those clients' numbers cannot move. A query that reads
 * `contacts`, `opportunities` or `stage_transitions` directly would count the
 * whole sub-account for every client in the share, AND show one business's
 * lead names to the other's logins — `share-census.test.ts` guards against it.
 *
 * Transitions are dropped through their opportunity, not their contact: a
 * transition's contact_id can be NULL. The anti-join reads a partial index
 * holding only false rows, which is empty for clients that don't share.
 */
export const FUNNEL_TRANSITIONS: SQL = sql`(
  SELECT ftr.*
  FROM stage_transitions ftr
  LEFT JOIN clients fcl ON fcl.id = ftr.client_id
  WHERE (ftr.source::text = 'tag') = (COALESCE(fcl.crm_mapping_mode::text, 'pipeline') = 'tags')
    AND NOT EXISTS (
      SELECT 1 FROM opportunities fsx WHERE fsx.id = ftr.opportunity_id AND fsx.share_counted = false
    )
)`;

/** The opportunities that belong to a client's funnel — see `FUNNEL_TRANSITIONS`. */
export const FUNNEL_OPPORTUNITIES: SQL = sql`(
  SELECT fop.*
  FROM opportunities fop
  LEFT JOIN clients fcl ON fcl.id = fop.client_id
  WHERE fop.from_tags = (COALESCE(fcl.crm_mapping_mode::text, 'pipeline') = 'tags')
    AND fop.share_counted IS NOT FALSE
)`;

/**
 * The contacts that are this client's — every contact for a client that
 * doesn't share; only the people the split gives it for one that does. Every
 * read of `contacts` that is not a join from an already-filtered ledger row
 * goes through this. See `FUNNEL_TRANSITIONS`.
 */
export const FUNNEL_CONTACTS: SQL = sql`(
  SELECT fct.* FROM contacts fct WHERE fct.share_counted IS NOT FALSE
)`;

/**
 * Narrows outbound-call rows from `webhook_events` (aliased by `w`) to calls to
 * this client's own leads.
 *
 * Always drops calls to a contact whose copy here is not this client's. For a
 * client in a share it also requires a copy that IS this client's: every
 * delivery is copied to every client in the share, so a call to the other
 * business's lead must not count. A client that doesn't share keeps counting
 * calls to contacts we never stored — leads from before the app was installed —
 * exactly as before.
 */
export function SHARE_CALL_FILTER(w: SQL): SQL {
  return sql`
    AND NOT EXISTS (
      SELECT 1 FROM contacts fxc
       WHERE fxc.client_id = ${w}.client_id
         AND fxc.ghl_contact_id = ${w}.payload->>'contactId'
         AND fxc.share_counted = false
    )
    AND (
      NOT EXISTS (SELECT 1 FROM clients fsc WHERE fsc.id = ${w}.client_id AND fsc.ghl_share_installation_id IS NOT NULL)
      OR EXISTS (
        SELECT 1 FROM contacts fcc
         WHERE fcc.client_id = ${w}.client_id
           AND fcc.ghl_contact_id = ${w}.payload->>'contactId'
           AND fcc.share_counted IS NOT FALSE
      )
    )`;
}

/* ------------------------------------------------------------------ *
 * Ad leads that never entered New lead
 * ------------------------------------------------------------------ */

/*
 * Ads that send people straight to a booking calendar create their GoHighLevel
 * card already in "Appointment Booked". It never passes a stage mapped to New
 * lead, so a lead count made only of New lead entries reads 0 beside a full
 * calendar: 0 leads against 16 appointments, while Meta reported 15, and Ask
 * told its user the tracking was broken (10 Dec 2026).
 *
 * So where a view counts ad leads, a person the paid rule accepts is also
 * counted as one lead when their card first arrived on the funnel, at whatever
 * mapped stage. Precisely, an arrival is a card that:
 *
 *   · belongs to this client's funnel and has a contact the paid rule accepts;
 *   · has reached a mapped stage — cards that only ever sat in unmapped stages
 *     are not on the dashboard at all;
 *   · has no New lead entry of its own, and the person none on another card
 *     before a day after this one arrived: someone who passed through New lead
 *     is already counted there, and a form landing in New lead minutes after
 *     the booking is the same lead;
 *   · is the person's first card on the funnel, so two bookings are one lead.
 *
 * It arrived when GoHighLevel says the card was created. Its first mapped move
 * stands in only where GoHighLevel gave no creation date: the first move we
 * see of an old card is dated at that move, which would count last year's lead
 * this month.
 *
 * A view that counts every lead (mode `all`) has no paid rule to say who came
 * from an ad, so only people carrying an ad platform's own id arrive this way.
 * Anyone else in a pipeline mapped without a New lead stage is, by that
 * mapping, not a lead — an outbound-email list, say.
 */

/** True when a contact row carries any id an ad platform put there. */
export const FROM_AD: SQL = sql`(c.meta_campaign_id IS NOT NULL OR c.facebook_lead_id IS NOT NULL
  OR c.google_campaign_id IS NOT NULL OR c.gclid IS NOT NULL
  OR c.tiktok_campaign_id IS NOT NULL OR c.ttclid IS NOT NULL)`;

export interface LeadArrivalScope {
  clientId: SQL;
  startUtc: SQL;
  endUtc: SQL;
  /** The paid rule, over the contact as `c`. */
  paid: SQL;
  /** The client's own cards unless a comparison says otherwise. */
  opportunities?: SQL;
}

/** A card's first mapped move, and its first entry to New lead, if either happened. */
function movesOf(alias: string): SQL {
  return sql`(
    SELECT MIN(fam.changed_at) AS first_at,
           MIN(fam.changed_at) FILTER (WHERE fam.to_canonical = 'new_lead') AS lead_at
      FROM stage_transitions fam
     WHERE fam.opportunity_id = ${sql.raw(alias)}.id AND fam.to_canonical IS NOT NULL
  )`;
}

/**
 * One row per ad-lead arrival in the window — see the note above.
 *
 * Built from the window outwards: first the cards that arrived in it without
 * passing through New lead, then every card of those people. Each figure looks
 * up only the people it could count; checking every card in the client's
 * history against every New lead entry took a client with 18,000 leads 90
 * times as long per figure, and a dashboard asks for about twenty.
 */
export function leadArrivals(p: LeadArrivalScope): SQL {
  const opportunities = p.opportunities ?? FUNNEL_OPPORTUNITIES;
  // The first mapped move is looked up only where GoHighLevel gave no date.
  const created = sql`COALESCE(fao.ghl_created_at, (
    SELECT MIN(fac.changed_at) FROM stage_transitions fac
     WHERE fac.opportunity_id = fao.id AND fac.to_canonical IS NOT NULL
  ))`;
  return sql`
    WITH came AS MATERIALIZED (
      SELECT fao.client_id, fao.id, fao.contact_id, COALESCE(fao.ghl_created_at, m.first_at) AS at
        FROM ${opportunities} fao
        JOIN contacts c ON c.id = fao.contact_id
        CROSS JOIN LATERAL ${movesOf("fao")} m
       WHERE fao.client_id = ${p.clientId}
         AND ${created} >= ${p.startUtc}
         AND ${created} < ${p.endUtc}
         AND (${p.paid})
         -- On the dashboard, and never through New lead.
         AND m.first_at IS NOT NULL
         AND m.lead_at IS NULL
    ),
    others AS MATERIALIZED (
      SELECT fax.id, fax.contact_id, COALESCE(fax.ghl_created_at, m.first_at) AS at, m.first_at, m.lead_at
        FROM ${opportunities} fax
        CROSS JOIN LATERAL ${movesOf("fax")} m
       WHERE fax.client_id = ${p.clientId}
         AND fax.contact_id IN (SELECT came.contact_id FROM came)
    )
    SELECT came.client_id, came.id AS opportunity_id, came.contact_id, came.at AS changed_at
      FROM came
     WHERE NOT EXISTS (
       SELECT 1 FROM others o
        WHERE o.contact_id = came.contact_id
          AND o.id <> came.id
          AND (
            -- The person passed through New lead on another card by the next day.
            o.lead_at < came.at + interval '1 day'
            -- Or this isn't their first card on the funnel.
            OR (o.first_at IS NOT NULL AND (o.at, o.id) < (came.at, came.id))
          )
     )`;
}

/**
 * The ledger a lead count reads: every stage move in the window, plus each
 * ad-lead arrival as a New lead row of its own. `rule` is the view's paid
 * rule, null where it counts every lead. Only the columns a count needs, so
 * both halves match.
 *
 * Every place that counts leads must read this rather than
 * `FUNNEL_TRANSITIONS`, or one screen shows the calendar's leads and another
 * doesn't. The other stages are unaffected: an arrival only ever adds a New
 * lead row.
 */
export function leadLedger(
  clientId: string,
  window: Pick<DateWindow, "startUtc" | "endUtc">,
  rule: SQL | null,
  relations: { opportunities?: SQL; transitions?: SQL } = {},
): SQL {
  const transitions = relations.transitions ?? FUNNEL_TRANSITIONS;
  return sql`(
    SELECT ftl.client_id, ftl.opportunity_id, ftl.contact_id, ftl.to_canonical, ftl.changed_at
      FROM ${transitions} ftl
     WHERE ftl.client_id = ${clientId}
       AND ftl.changed_at >= ${window.startUtc}
       AND ftl.changed_at < ${window.endUtc}
    UNION ALL
    SELECT fla.client_id, fla.opportunity_id, fla.contact_id, 'new_lead'::canonical_stage, fla.changed_at
      FROM (${leadArrivals({
        clientId: sql`${clientId}`,
        startUtc: sql`${window.startUtc}`,
        endUtc: sql`${window.endUtc}`,
        paid: rule ?? FROM_AD,
        opportunities: relations.opportunities,
      })}) fla
  )`;
}

/**
 * A client's pipeline funnel whatever its mode — for the Map-by-tag preview,
 * which compares the two ways of counting for a client already on tags.
 */
export const PIPELINE_TRANSITIONS: SQL = sql`(
  SELECT ftp.* FROM stage_transitions ftp
  WHERE ftp.source::text <> 'tag'
    AND NOT EXISTS (
      SELECT 1 FROM opportunities fpx WHERE fpx.id = ftp.opportunity_id AND fpx.share_counted = false
    )
)`;

export const PIPELINE_OPPORTUNITIES: SQL = sql`(
  SELECT fpo.* FROM opportunities fpo
  WHERE NOT fpo.from_tags AND fpo.share_counted IS NOT FALSE
)`;

/**
 * The step a tag lead is in now, stored on its stand-in opportunity as
 * `current_stage_ghl_id = 'tag:<step>'` because it has no pipeline stage row.
 * Every helper below needs the opportunity as `o` and its LEFT JOINed
 * `pipeline_stages` as `ps`.
 */
const TAG_STEP = sql`split_part(o.current_stage_ghl_id, ':', 2)`;

/** Current canonical stage, as text: the mapped pipeline stage, or the tag step. */
export const OPP_CANONICAL: SQL = sql`COALESCE(ps.canonical_stage::text, CASE WHEN o.from_tags THEN ${TAG_STEP} END)`;

/**
 * A fixed string from this file as an SQL literal. Inlined rather than bound,
 * because a bind parameter inside CASE or ARRAY[] has no type for Postgres to
 * infer; these are compile-time constants, never user input.
 */
const literal = (s: string) => sql.raw(`'${s.replace(/'/g, "''")}'`);

/** Current stage's display name. A tag lead shows the step it reached. */
export const OPP_STAGE_NAME: SQL = sql`COALESCE(ps.ghl_stage_name, CASE WHEN o.from_tags THEN CASE ${TAG_STEP} ${sql.join(
  CANONICAL_STAGES.map((s) => sql`WHEN ${literal(s)} THEN ${literal(STAGE_LABELS[s])}`),
  sql` `,
)} END END)`;

/** Current stage's pipeline name. Tag leads all sit in "Tags". */
export const OPP_PIPELINE_NAME: SQL = sql`COALESCE(ps.ghl_pipeline_name, CASE WHEN o.from_tags THEN 'Tags' END)`;

/** Sort position of the current stage. Tag steps follow the funnel's order. */
export const OPP_STAGE_ORDER: SQL = sql`COALESCE(ps.display_order, CASE WHEN o.from_tags THEN array_position(ARRAY[${sql.join(
  CANONICAL_STAGES.map((s) => literal(s)),
  sql`, `,
)}]::text[], ${TAG_STEP}) END)`;
