import { describe, it, expect } from "vitest";
import { parseAnswer, parseInline, plainAnswer } from "./answer-markdown";

/**
 * The little markdown an Ask answer may carry. Before this, "**$1,234**" and a
 * table's pipes reached the reader as typed.
 */

describe("inline styles", () => {
  it("reads **bold** and *emphasis*", () => {
    expect(parseInline("Spend was **$2,847.32** — *up* on last month.")).toEqual([
      { text: "Spend was " },
      { text: "$2,847.32", bold: true },
      { text: " — " },
      { text: "up", em: true },
      { text: " on last month." },
    ]);
    expect(parseInline("__Leads__: 46")).toEqual([{ text: "Leads", bold: true }, { text: ": 46" }]);
  });

  it("leaves a lone star or underscore as the text it is", () => {
    for (const t of ["act_123_456", "5 * 3 = 15", "a*b", "2 * spend", "cost_per_lead", "** not bold **"]) {
      expect(parseInline(t), t).toEqual([{ text: t }]);
    }
  });

  it("keeps underscores inside a name, and reads a backslash as 'this character itself'", () => {
    expect(parseInline("FB__Leads__Dec spent $40")).toEqual([{ text: "FB__Leads__Dec spent $40" }]);
    expect(parseInline("Spend was \\$1,234 and \\*not\\* bold")).toEqual([{ text: "Spend was $1,234 and *not* bold" }]);
    expect(parseInline("a \\_b\\_ c")).toEqual([{ text: "a _b_ c" }]);
  });

  it("shows a link as its words and code as its contents", () => {
    expect(parseInline("See [the Ads tab](https://evil.example/x) and `CPM`.")).toEqual([{ text: "See the Ads tab and CPM." }]);
  });
});

describe("blocks", () => {
  it("reads paragraphs, bullet lists and numbered lists", () => {
    const blocks = parseAnswer(
      "Meta did well.\nLeads rose.\n\n- 46 leads\n- **$61.90** each\n  across both campaigns\n\n1. Keep the video\n2. Stop the carousel",
    );
    expect(blocks).toEqual([
      { kind: "p", lines: [[{ text: "Meta did well." }], [{ text: "Leads rose." }]] },
      {
        kind: "ul",
        items: [[{ text: "46 leads" }], [{ text: "$61.90", bold: true }, { text: " each across both campaigns" }]],
      },
      { kind: "ol", start: 1, items: [[{ text: "Keep the video" }], [{ text: "Stop the carousel" }]] },
    ]);
  });

  it("reads a table with its header row", () => {
    const blocks = parseAnswer("| Campaign | Spend | Leads |\n|---|---:|---:|\n| LASIK | $1,200.00 | **20** |\n| Cataract | $400.00 | 10 |");
    expect(blocks).toEqual([
      {
        kind: "table",
        head: [[{ text: "Campaign" }], [{ text: "Spend" }], [{ text: "Leads" }]],
        rows: [
          [[{ text: "LASIK" }], [{ text: "$1,200.00" }], [{ text: "20", bold: true }]],
          [[{ text: "Cataract" }], [{ text: "$400.00" }], [{ text: "10" }]],
        ],
      },
    ]);
  });

  it("keeps an escaped pipe inside its cell — campaign names carry them", () => {
    // As Ask wrote it on real data (10 Dec 2026).
    const blocks = parseAnswer(
      "| Campaign | Spend | CRM leads | Cost per lead |\n|---|---:|---:|---:|\n| Leads New \\| Brand \\| 7 Sep | $1,510.28 | 16 | $94.39 |\n| Engagement \\| Brand \\| IG Profile Visits \\| 27 Oct | $149.20 | 0 | — |",
    );
    expect(blocks).toEqual([
      {
        kind: "table",
        head: [[{ text: "Campaign" }], [{ text: "Spend" }], [{ text: "CRM leads" }], [{ text: "Cost per lead" }]],
        rows: [
          [[{ text: "Leads New | Brand | 7 Sep" }], [{ text: "$1,510.28" }], [{ text: "16" }], [{ text: "$94.39" }]],
          [[{ text: "Engagement | Brand | IG Profile Visits | 27 Oct" }], [{ text: "$149.20" }], [{ text: "0" }], [{ text: "—" }]],
        ],
      },
    ]);
  });

  it("turns a heading it was told not to write into a bold line", () => {
    expect(parseAnswer("## Summary\nAll good.")).toEqual([
      { kind: "p", lines: [[{ text: "Summary", bold: true }], [{ text: "All good." }]] },
    ]);
  });

  it("🔴 never produces markup: tags stay text", () => {
    const blocks = parseAnswer('<img src=x onerror="alert(1)"> **<b>hi</b>**');
    expect(blocks).toEqual([
      { kind: "p", lines: [[{ text: '<img src=x onerror="alert(1)"> ' }, { text: "<b>hi</b>", bold: true }]] },
    ]);
  });
});

describe("for a screen reader", () => {
  it("reads the words without the markers", () => {
    expect(plainAnswer("**Meta** spent $2,847.32.\n\n- 46 leads\n- $61.90 each")).toBe(
      "Meta spent $2,847.32. 46 leads. $61.90 each",
    );
  });
});
