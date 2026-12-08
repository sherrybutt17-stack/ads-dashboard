import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The client sidebar's items. Report is hidden on request (27 Oct 2026) —
 * commented out, not deleted, so it can come back — while the report page
 * itself stays, because emailed and shared report links open it.
 */

const NAV = readFileSync(join(__dirname, "ClientSideNav.tsx"), "utf8");
const LIVE = NAV.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("the client sidebar", () => {
  it("🔴 shows no Report item", () => {
    expect(LIVE).not.toContain('label: "Report"');
    expect(LIVE).not.toContain("match: `/c/${slug}/report`");
  });

  it("keeps everything else", () => {
    for (const label of ["Overview", "Board", "Present", "Connections", "Branding", "All clients"]) {
      expect(LIVE, label).toContain(`label: "${label}"`);
    }
  });

  it("🔴 offers Ask only to staff, and only when the page passes its link", () => {
    // The page decides (Growth Guild's clients, staff not previewing as the
    // client); the sidebar never infers it, since it knows neither.
    expect(LIVE).toContain('label: "Ask"');
    expect(LIVE).toMatch(/\.\.\.\(staff && askHref\s*\?/);
    expect(LIVE).not.toMatch(/askHref\s*=\s*`/);
  });

  it("is given the Ask link by every page that shows the sidebar, from the one rule", () => {
    for (const page of [
      ["page.tsx"],
      ["board", "page.tsx"],
      ["board", "edit", "page.tsx"],
      ["branding", "page.tsx"],
      ["setup", "page.tsx"],
      ["ask", "page.tsx"],
    ]) {
      const src = readFileSync(join(__dirname, "..", "app", "c", "[slug]", ...page), "utf8");
      expect(src, page.join("/")).toContain("askHref=");
      if (page[0] !== "ask") expect(src, page.join("/")).toContain("askAllowedForClient(client)");
    }
  });

  it("leaves the report page reachable for the links that open it", () => {
    expect(readFileSync(join(__dirname, "..", "app", "c", "[slug]", "report", "page.tsx"), "utf8")).toContain(
      "export default",
    );
  });
});
