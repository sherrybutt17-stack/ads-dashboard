import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * `.client-card` — a client's card on the agency's roll-up.
 *
 * It used to be washed in the client's own colour, and this file brute-forced
 * every brand colour a client could choose to keep that wash readable. The
 * Verispend design (Dec 2026) wears one accent and shows the client list as
 * plain cards, so the wash is gone and with it the colour budget it had to
 * protect. What is left to hold is that it STAYS gone: a wash re-added here
 * would put a client-chosen colour under the card's text with nothing
 * measuring it.
 */

const CSS = readFileSync(join(process.cwd(), "src", "app", "globals.css"), "utf8");
const CARDS = readFileSync(join(process.cwd(), "src", "components", "ClientCards.tsx"), "utf8");

function rule(selector: string): string {
  const from = CSS.indexOf(`${selector} {`);
  expect(from, `globals.css no longer declares ${selector}`).toBeGreaterThan(-1);
  return CSS.slice(from, CSS.indexOf("\n}", from));
}

describe(".client-card", () => {
  it("is a plain card: the card surface, no client-colour wash", () => {
    const body = rule(".client-card");
    expect(body).toMatch(/background:\s*var\(--card-bg\)/);
    expect(body, "a client-colour wash came back without a contrast check").not.toMatch(
      /color-mix\([^)]*var\(--accent\)/,
    );
  });

  it("keeps the accent on the monogram, as a measured fill", () => {
    // `.accent-fill` carries --accent-ink and is held by accent-text.test.ts.
    expect(CARDS).toContain("accent-fill");
  });
});
