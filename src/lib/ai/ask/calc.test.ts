import { describe, it, expect } from "vitest";
import type { AllowedFigure } from "../brief";
import { calculate, formatCalc } from "./calc";

/**
 * Ask's calculator. The test this file exists for: a number nobody returned
 * cannot be laundered through it into a "verified" figure.
 */

const FIGURES: AllowedFigure[] = [
  { value: 1234.56, kind: "money", label: "Meta: Ad spend" },
  { value: 987.1, kind: "money", label: "Google: Ad spend" },
  { value: 46, kind: "count", label: "Meta: Leads" },
  { value: 12, kind: "count", label: "Meta: Appointments" },
  { value: 742, kind: "count", label: "Meta: Link clicks" },
  { value: 96191, kind: "count", label: "Meta: Impressions" },
  { value: 30, kind: "count", label: "days in the period" },
  { value: 0, kind: "count", label: "Meta: Closed deals" },
];

const run = (expression: string, unit: Parameters<typeof calculate>[1] = "number") =>
  calculate(expression, unit, FIGURES, "USD");

describe("what it works out", () => {
  it("adds spend across platforms, in the client's currency", () => {
    expect(run("1234.56 + 987.10", "money")).toMatchObject({ ok: true, display: "$2,221.66" });
    expect(run("$1,234.56 + $987.10", "money")).toMatchObject({ ok: true, display: "$2,221.66" });
  });

  it("works out differences, averages, ratios and percentages", () => {
    expect(run("1234.56 - 987.10", "money")).toMatchObject({ ok: true, display: "$247.46" });
    expect(run("1234.56 / 30", "money")).toMatchObject({ ok: true, display: "$41.15" });
    expect(run("(1234.56 + 987.10) / 2", "money")).toMatchObject({ ok: true, display: "$1,110.83" });
    // Cost per 1,000 impressions and click-through rate.
    expect(run("1234.56 / 96191 * 1000", "money")).toMatchObject({ ok: true, display: "$12.83" });
    expect(run("742 / 96191 * 100", "percent")).toMatchObject({ ok: true, display: "0.8%" });
    // Percentage change, and a fall stated by its size too.
    const fall = run("(987.10 - 1234.56) / 1234.56 * 100", "percent");
    expect(fall).toMatchObject({ ok: true, display: "-20.0%" });
  });

  it("reads the operators people paste: × ÷ and a typographic minus", () => {
    expect(run("(1234.56 + 987.10) ÷ 2", "money")).toMatchObject({ ok: true, display: "$1,110.83" });
    expect(run("742 ÷ 96191 × 100", "percent")).toMatchObject({ ok: true, display: "0.8%" });
    expect(run("1234.56 − 987.10", "money")).toMatchObject({ ok: true, display: "$247.46" });
  });

  it("reads N% as a percentage, matched against the percentages returned", () => {
    const withShare = [...FIGURES, { value: 26.1, kind: "percent" as const, label: "Meta: Booking rate" }];
    // 26.1% of 46 leads — never 46 × 26.1.
    expect(calculate("46 * 26.1%", "count", withShare, "USD")).toMatchObject({ ok: true, display: "12.01" });
    // A percentage nobody returned is refused, like any other number.
    expect(calculate("46 * 5%", "count", withShare, "USD").ok).toBe(false);
    // "$46" only matches money, "26.1%" only a percentage.
    expect(calculate("$46 + 12", "count", withShare, "USD").ok).toBe(false);
  });

  it("names the figure each number came from", () => {
    const out = run("1234.56 + 987.10", "money");
    expect(out.ok && out.operands).toEqual(["1234.56 = Meta: Ad spend", "987.10 = Google: Ad spend"]);
  });
});

describe("🔴 what it refuses", () => {
  it("a number no tool returned", () => {
    const out = run("1234.56 + 300", "money");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toContain("300 is not a figure the tools returned");
  });

  it("a figure written other than as it was returned: matching is exact, not the answer check's rounding", () => {
    // "2847" is not $2,847.32; a written "1" is not a 0.8% CTR.
    const ctr = [...FIGURES, { value: 0.8, kind: "percent" as const, label: "Meta: CTR" }, { value: 1.23, kind: "percent" as const, label: "CTR" }];
    expect(calculate("1234.56 + 300 * 1", "money", ctr, "USD").ok).toBe(false);
    expect(calculate("1235 - 987.10", "money", ctr, "USD").ok).toBe(false);
    // Written to fewer places than held is fine: $151.27 for 151.2738.
    const cpm = [...FIGURES, { value: 151.2738, kind: "money" as const, label: "CPM" }];
    expect(calculate("151.27 - 41.15", "money", [...cpm, { value: 41.152, kind: "money" as const, label: "x" }], "USD").ok).toBe(true);
  });

  it("🔴 every way the review found to launder a made-up number through a scale", () => {
    // 11 Dec 2026: each of these passed as a verified figure.
    expect(run("1234.56 + 300 * 1", "money").ok).toBe(false);
    expect(run("1234.56 + 10 * 30", "money").ok).toBe(false);
    expect(run("1234.56 / 1234.56 * 300", "money").ok).toBe(false);
    expect(run("1234.56 + (2 + 3)", "money").ok).toBe(false);
    // A scaled part is never added, even when 100 is also some figure ("+100.0%").
    const hundred = [...FIGURES, { value: 100, kind: "percent" as const, label: "Leads change" }];
    expect(calculate("1234.56 + 12 * 100", "money", hundred, "USD").ok).toBe(false);
  });

  it("a scale that divides BY a figure, or stands alone", () => {
    expect(run("1000 / 1234.56").ok).toBe(false);
    expect(run("100 * 1000").ok).toBe(false);
  });

  it("lets only 100, 1,000 and an average's count scale a figure", () => {
    expect(run("12 / 46 * 100", "percent")).toMatchObject({ ok: true, display: "26.1%" });
    expect(run("(46 + 12 + 742) / 3")).toMatchObject({ ok: true, display: "266.67" });
    // Not a count that doesn't match the sum, not a lone figure over a count, not a fraction, not a week.
    expect(run("(46 + 12) / 3").ok).toBe(false);
    expect(run("46 / 3").ok).toBe(false);
    expect(run("1234.56 * 1.5").ok).toBe(false);
    expect(run("1234.56 * 7").ok).toBe(false);
    expect(run("1234.56 / 5000").ok).toBe(false);
  });

  it("🔴 money in two currencies, whatever the result is called", () => {
    const two: AllowedFigure[] = [
      { value: 1500, kind: "money", label: "Meta: Ad spend", currency: "USD" },
      { value: 1000, kind: "money", label: "Google: Ad spend", currency: "CAD" },
      { value: 750, kind: "money", label: "Meta: Budget left", currency: "USD" },
    ];
    expect(calculate("1500 + 1000", "money", two, "USD")).toMatchObject({ ok: false });
    expect(!calculate("1500 + 1000", "money", two, "USD").ok && (calculate("1500 + 1000", "money", two, "USD") as { error: string }).error).toContain(
      "mixes money in USD and CAD",
    );
    expect(calculate("(1500 - 1000) / 1000 * 100", "percent", two, "USD").ok).toBe(false);
    // One currency is fine — and the result is written in it.
    expect(calculate("1500 - 750", "money", two, "CAD")).toMatchObject({ ok: true, display: "$750.00", currency: "USD" });
    expect(calculate("1000 / 100", "money", two, "USD")).toMatchObject({ ok: true, display: "CA$10.00", currency: "CAD" });
  });

  it("dividing by zero", () => {
    const out = run("46 / 0");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toContain("divides by zero");
  });

  it("anything that is not arithmetic", () => {
    for (const bad of ["leads / spend", "46 +", "(46 + 12", "46 12", "Math.max(46, 12)", "", "46"]) {
      expect(run(bad).ok, bad).toBe(false);
    }
  });
});

describe("how a result is written", () => {
  it("money to the cent, percentages to one place, counts as they are", () => {
    expect(formatCalc(2221.664, "money", "USD")).toBe("$2,221.66");
    expect(formatCalc(26.08695, "percent", "USD")).toBe("26.1%");
    expect(formatCalc(15.333333, "count", "USD")).toBe("15.33");
    expect(formatCalc(58, "count", "USD")).toBe("58");
    expect(formatCalc(41.152, "money", "CAD")).toBe("CA$41.15");
  });
});
