import type { AllowedFigure, FigureKind } from "../brief";
import { formatCurrency } from "@/lib/metrics/compute";

/**
 * Ask's calculator: sums, differences, averages and percentages of figures the
 * other tools returned.
 *
 * ── Why the model may not do this in its head ──────────────────────────
 *
 * Every number in an answer is checked against the figures the tools returned,
 * and a figure the model worked out itself matches none of them — so before
 * this, Ask either refused ("I can't calculate that") or wrote a correct sum
 * that was flagged as unverified. A sum done here IS a tool result, so the
 * answer that quotes it passes the check honestly.
 *
 * ── 🔴 Its inputs are checked too, strictly ────────────────────────────
 *
 * A calculator that took any number would launder an invented figure into a
 * "verified" one: "$1,200 + $300", with the $300 made up. So:
 *
 *   · every number must be a figure a tool returned (or the question gave),
 *     written as it was given — "2847.32", not "2847" — and with its marker,
 *     if any, matching: "$46" only matches money, "26.1%" only a percentage.
 *     The answer check's tolerance (rounding, 0.5%) is for prose, not inputs:
 *     with it, a written "1" matched a 0.8% CTR, and "1234.56 + 300 × 1"
 *     passed as verified (review, 11 Dec 2026);
 *   · the only bare numbers are a scale and an average's count: × or ÷ 100
 *     (a percentage) or 1,000 (a cost per thousand), and ÷ N under a sum of
 *     exactly N figures;
 *   · a scaled part is never added to or taken from anything;
 *   · money in two currencies is never combined.
 *
 * Pure: the figures and the currency arrive as arguments.
 */

export const CALC_UNITS = ["money", "percent", "count", "number"] as const;
export type CalcUnit = (typeof CALC_UNITS)[number];

export type CalcOutcome =
  | { ok: true; value: number; display: string; operands: string[]; currency: string | null }
  | { ok: false; error: string };

type Marker = "money" | "percent" | "any";

type Node =
  | { t: "num"; value: number; written: number; decimals: number; marker: Marker; raw: string }
  | { t: "neg"; arg: Node }
  | { t: "bin"; op: "+" | "-" | "*" | "/"; left: Node; right: Node };

type Token = { t: "num"; value: number; written: number; decimals: number; marker: Marker; raw: string } | { t: "op"; op: string };

const MAX_CHARS = 300;
const MAX_NUMBERS = 24;
const SCALES = new Set([100, 1000]);

const HOW = "Write it with numbers and + - * / ( ) only, for example (1234.56 - 987.10) / 987.10 * 100.";

/** A figure as written: "$1,234.56", "1234.56", "12.5%", ".5". */
const NUMBER = /^([$£€])?\s?((?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?)(%)?/;

function tokenize(input: string): Token[] | string {
  const s = input
    .replace(/[×✕]/g, "*")
    .replace(/÷/g, "/")
    .replace(/[−–—]/g, "-");
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ("+-*/()".includes(ch)) {
      out.push({ t: "op", op: ch });
      i++;
      continue;
    }
    const m = NUMBER.exec(s.slice(i));
    const digits = (m?.[2] ?? "").replace(/,/g, "");
    if (!m || !/\d/.test(digits)) return `"${s.slice(i, i + 12)}" is not a number or an operator. ${HOW}`;
    const written = Number(digits);
    const percent = Boolean(m[3]);
    out.push({
      t: "num",
      // "26.1%" is worked with as 0.261, and checked as the percentage 26.1.
      value: percent ? written / 100 : written,
      written,
      decimals: digits.includes(".") ? digits.split(".")[1].length : 0,
      marker: m[1] ? "money" : percent ? "percent" : "any",
      raw: m[0].trim(),
    });
    i += m[0].length;
  }
  return out;
}

/** Recursive descent: expr = term (± term)*; term = factor (×÷ factor)*; factor = ±factor | number | (expr). */
function parse(tokens: Token[]): Node | string {
  let pos = 0;
  const peek = () => tokens[pos];

  function factor(): Node | string {
    const tok = tokens[pos++];
    if (!tok) return `The calculation ends too soon. ${HOW}`;
    if (tok.t === "num") return tok;
    if (tok.op === "-" || tok.op === "+") {
      const arg = factor();
      if (typeof arg === "string") return arg;
      return tok.op === "-" ? { t: "neg", arg } : arg;
    }
    if (tok.op === "(") {
      const inner = expr();
      if (typeof inner === "string") return inner;
      const close = tokens[pos++];
      if (!close || close.t !== "op" || close.op !== ")") return `A bracket is not closed. ${HOW}`;
      return inner;
    }
    return `"${tok.op}" is out of place. ${HOW}`;
  }

  function term(): Node | string {
    let left = factor();
    while (typeof left !== "string") {
      const tok = peek();
      if (!tok || tok.t !== "op" || (tok.op !== "*" && tok.op !== "/")) break;
      pos++;
      const right = factor();
      if (typeof right === "string") return right;
      left = { t: "bin", op: tok.op, left, right };
    }
    return left;
  }

  function expr(): Node | string {
    let left = term();
    while (typeof left !== "string") {
      const tok = peek();
      if (!tok || tok.t !== "op" || (tok.op !== "+" && tok.op !== "-")) break;
      pos++;
      const right = term();
      if (typeof right === "string") return right;
      left = { t: "bin", op: tok.op, left, right };
    }
    return left;
  }

  const root = expr();
  if (typeof root === "string") return root;
  if (pos < tokens.length) return `Something is left over after the calculation. ${HOW}`;
  return root;
}

function count(node: Node): number {
  if (node.t === "num") return 1;
  if (node.t === "neg") return count(node.arg);
  return count(node.left) + count(node.right);
}

/** How many figures a sum adds: "a + b + c" is 3. Anything else is one term. */
function sumTerms(node: Node): number {
  return node.t === "bin" && node.op === "+" ? sumTerms(node.left) + sumTerms(node.right) : 1;
}

/** A written number is this figure: exactly, or the figure to the places it was written to. */
function isFigure(n: Extract<Node, { t: "num" }>, a: AllowedFigure): boolean {
  if (n.marker !== "any" && a.kind !== n.marker) return false;
  if (Math.abs(n.written - a.value) < 1e-9) return true;
  if (n.decimals === 0) return false;
  const f = 10 ** n.decimals;
  return Math.round(a.value * f) / f === n.written;
}

/**
 * What a part of the sum is:
 *   · "figure" — built from returned figures alone;
 *   · "scaled" — a figure times or over a bare scale or an average's count;
 *   · "bare"   — a number nobody returned.
 */
type State = "figure" | "scaled" | "bare";

interface Checked {
  operands: string[];
  problems: string[];
  currencies: Set<string>;
}

function check(node: Node, allowed: readonly AllowedFigure[], c: Checked): State {
  if (node.t === "num") {
    const match = allowed.find((a) => isFigure(node, a));
    if (match) {
      c.operands.push(`${node.raw} = ${match.label}`);
      if (match.kind === "money" && match.currency) c.currencies.add(match.currency);
      return "figure";
    }
    return "bare";
  }
  if (node.t === "neg") return check(node.arg, allowed, c);

  const bareValue = (n: Node) => (n.t === "num" ? n : n.t === "neg" && n.arg.t === "num" ? n.arg : null);
  /*
   * A bare 100 or 1,000 beside × or ÷ is a scale, even when some figure is also
   * 100 ("+100.0% vs previous period"): read as a figure it would make the
   * product addable, and "a + 3 × 100" would pass.
   */
  const isScale = (n: Node) => {
    const v = bareValue(n);
    return Boolean(v && v.marker === "any" && SCALES.has(v.written));
  };
  if (node.op === "*" || node.op === "/") {
    const scaleRight = isScale(node.right);
    const scaleLeft = node.op === "*" && !scaleRight && isScale(node.left);
    if (scaleRight || scaleLeft) {
      const other = scaleRight ? node.left : node.right;
      const state = check(other, allowed, c);
      if (state === "bare") {
        c.problems.push(`${bareValue(other)?.raw ?? "a part of the calculation"} is not a figure the tools returned, so it cannot be scaled`);
        return "figure";
      }
      c.operands.push(`${bareValue(scaleRight ? node.right : node.left)!.raw} (a scale)`);
      return "scaled";
    }
  }

  const left = check(node.left, allowed, c);
  const right = check(node.right, allowed, c);
  const reject = (side: Node, why: string): State => {
    const n = bareValue(side);
    c.problems.push(n ? `${n.raw} ${why}` : `a part of the calculation ${why}`);
    return "figure";
  };

  switch (node.op) {
    case "+":
    case "-":
      // Nothing invented is ever added, and nothing scaled: "a + 10 × 30" adds 300.
      if (left !== "figure") return reject(node.left, "is not a figure the tools returned, so it cannot be added or taken away");
      if (right !== "figure") return reject(node.right, "is not a figure the tools returned, so it cannot be added or taken away");
      return "figure";
    case "*":
      if (left !== "bare" && right !== "bare") return left === "scaled" || right === "scaled" ? "scaled" : "figure";
      return reject(left === "bare" ? node.left : node.right, "is not a figure the tools returned; only 100 and 1000 may scale a figure");
    case "/": {
      if (left === "bare") return reject(node.left, "is not a figure the tools returned, so it cannot be divided");
      if (right !== "bare") return left === "scaled" || right === "scaled" ? "scaled" : "figure";
      // An average: a sum of N returned figures over N.
      const n = bareValue(node.right);
      if (n && n.marker === "any" && Number.isInteger(n.written) && n.written >= 2 && left === "figure" && sumTerms(node.left) === n.written) {
        c.operands.push(`${n.raw} (the number of figures averaged)`);
        return "scaled";
      }
      return reject(node.right, "is not a figure the tools returned; divide only by a figure, by 100 or 1000, or a sum of N figures by N");
    }
  }
}

function evaluate(node: Node): number {
  if (node.t === "num") return node.value;
  if (node.t === "neg") return -evaluate(node.arg);
  const a = evaluate(node.left);
  const b = evaluate(node.right);
  switch (node.op) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      return b === 0 ? NaN : a / b;
  }
}

function plain(v: number): string {
  return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** The result as it should be written: money in its currency, a percentage to one place. */
export function formatCalc(value: number, unit: CalcUnit, currency: string): string {
  switch (unit) {
    case "money":
      return formatCurrency(value, currency);
    case "percent":
      return `${value.toFixed(1)}%`;
    case "count":
    case "number":
      return plain(value);
  }
}

export function calcKind(unit: CalcUnit): FigureKind {
  return unit === "money" ? "money" : unit === "percent" ? "percent" : "count";
}

export function calculate(
  expression: string,
  unit: CalcUnit,
  allowed: readonly AllowedFigure[],
  /** The currency to write money in when no figure in the sum says which. */
  fallbackCurrency: string,
): CalcOutcome {
  if (expression.length > MAX_CHARS) return { ok: false, error: `The calculation is too long. Split it into steps.` };
  const tokens = tokenize(expression);
  if (typeof tokens === "string") return { ok: false, error: tokens };
  if (tokens.length === 0) return { ok: false, error: `There is nothing to calculate. ${HOW}` };
  const tree = parse(tokens);
  if (typeof tree === "string") return { ok: false, error: tree };

  const n = count(tree);
  if (n > MAX_NUMBERS) return { ok: false, error: "The calculation has too many numbers. Split it into steps." };
  if (n < 2) return { ok: false, error: "There is nothing to calculate: give two or more figures." };

  const c: Checked = { operands: [], problems: [], currencies: new Set() };
  const state = check(tree, allowed, c);
  if (state === "bare" && c.problems.length === 0) c.problems.push("no number in it is a figure the tools returned");
  if (c.problems.length > 0) {
    return {
      ok: false,
      error: `${[...new Set(c.problems)].join("; ")}. Use only figures the tools returned, written as they gave them.`,
    };
  }
  if (c.currencies.size > 1) {
    return {
      ok: false,
      error: `This mixes money in ${[...c.currencies].join(" and ")}, which cannot be added, taken away or compared. Give each platform's figure in its own currency.`,
    };
  }

  const value = evaluate(tree);
  if (!Number.isFinite(value)) return { ok: false, error: "That divides by zero, so it has no answer." };
  const currency = [...c.currencies][0] ?? null;
  return { ok: true, value, display: formatCalc(value, unit, currency ?? fallbackCurrency), operands: c.operands, currency };
}
