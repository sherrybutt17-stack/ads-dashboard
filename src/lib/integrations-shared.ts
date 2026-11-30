/**
 * Types and labels for the platform Integrations page, shared by the
 * server-side loader (`platform-integrations.ts`) and the browser table.
 *
 * Kept apart from the loader on purpose: the loader imports the database, and
 * a client component importing a VALUE from it would drag server-only code into
 * the browser bundle.
 */

export type IntegrationKind = "crm" | "meta" | "google" | "tiktok" | "alerts";

export const KIND_LABEL: Record<IntegrationKind, string> = {
  crm: "GoHighLevel",
  meta: "Meta ads",
  google: "Google Ads",
  tiktok: "TikTok ads",
  alerts: "Alerts",
};

/**
 * What a platform member limited to assigned agencies sees when none are
 * assigned yet — in place of an all-clear that would be true only because
 * there is nothing to look at.
 */
export const NO_AGENCIES_ASSIGNED = "No agencies are assigned to you yet. Ask a superadmin to add some.";

/**
 * live     — connected and data is arriving
 * warning  — connected, but behind or about to lapse
 * broken   — connected once, but no data can arrive until someone acts
 * paused   — deliberately off
 * missing  — never connected (shown so the gap is visible, never counted)
 */
export type ConnectionState = "live" | "warning" | "broken" | "paused" | "missing";

export interface ConnectionItem {
  kind: IntegrationKind;
  name: string;
  /** The provider's id for it, when there is one. */
  ref: string | null;
  state: ConnectionState;
  note: string;
}

export interface ClientIntegrations {
  id: string;
  name: string;
  slug: string;
  agencyId: string;
  agency: string;
  needsAttention: boolean;
  items: ConnectionItem[];
  /** Connected accounts (live or warning) per kind, for the row summary. */
  connected: Partial<Record<IntegrationKind, number>>;
}

export interface IntegrationsOverview {
  clients: ClientIntegrations[];
  totals: {
    connectionsLive: number;
    byKind: Partial<Record<IntegrationKind, number>>;
    needsAttention: number;
    agenciesNeedingAttention: number;
    activeClients: number;
    otherClients: number;
  };
}
