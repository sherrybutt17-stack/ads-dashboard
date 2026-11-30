import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntegrationsTable } from "./IntegrationsTable";
import { NO_AGENCIES_ASSIGNED, type ClientIntegrations } from "@/lib/integrations-shared";

/*
 * The Integrations table, rendered to HTML. Two things the review found:
 * the client's name promised its Connections page and opened the dashboard
 * instead, and the filter was a hand-rolled lime tab strip where the house
 * filter is the `.chip` toggle.
 */

const client = (over: Partial<ClientIntegrations> = {}): ClientIntegrations => ({
  id: "c-1",
  name: "Alpha Clinic",
  slug: "alpha-clinic",
  agencyId: "ag-1",
  agency: "Northside Agency",
  needsAttention: true,
  items: [{ kind: "meta", name: "Alpha ads", ref: "act_1", state: "broken", note: "Facebook sign-in expired" }],
  connected: {},
  ...over,
});

const render = (props: Parameters<typeof IntegrationsTable>[0]) =>
  renderToStaticMarkup(createElement(IntegrationsTable, props));

describe("IntegrationsTable", () => {
  it("🔴 links a client to its Connections page", () => {
    const html = render({ rows: [client()] });
    expect(html).toContain('href="/c/alpha-clinic/setup"');
    expect(html).not.toContain('href="/c/alpha-clinic"');
  });

  it("filters with the house chips, pressed state and all", () => {
    const html = render({ rows: [client(), client({ id: "c-2", name: "Beta", needsAttention: false })] });
    expect(html).toMatch(/<button type="button" aria-pressed="true" class="chip[^"]*">All<\/button>/);
    expect(html).toMatch(/<button type="button" aria-pressed="false" class="chip[^"]*">Needs attention \(1\)<\/button>/);
    expect(html).not.toContain("--lime");
    expect(html).not.toContain('role="tab"');
  });

  it("says why it is empty for a member with no agencies", () => {
    expect(render({ rows: [] })).toContain("No clients match.");
    expect(render({ rows: [], emptyNote: NO_AGENCIES_ASSIGNED })).toContain(NO_AGENCIES_ASSIGNED);
  });
});
