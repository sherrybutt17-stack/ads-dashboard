/**
 * The little markdown an Ask answer may carry, read into plain blocks.
 *
 * Answers were shown as raw text, so a model's "**$1,234**" and its tables
 * arrived as stars and pipes. This reads the few things the instructions
 * allow — paragraphs, "- " and "1." lists, **bold**, *emphasis* and one small
 * table — and nothing else.
 *
 * 🔴 Never HTML. The model's words are not trusted markup: this returns text
 * and flags, and the panel renders them as React text nodes, so a "<script>"
 * in an answer is shown as those characters and does nothing. A link is shown
 * as its words, never as a link.
 *
 * Pure and dependency-free, so the client component can import it.
 */

export interface Span {
  text: string;
  bold?: true;
  em?: true;
}

export type Block =
  | { kind: "p"; lines: Span[][] }
  | { kind: "ul"; items: Span[][] }
  | { kind: "ol"; start: number; items: Span[][] }
  | { kind: "table"; head: Span[][] | null; rows: Span[][][] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/**
 * A backslash before markdown punctuation means the character itself: "\\$5"
 * is "$5", "\\*x\\*" is "*x*", never emphasis. Each is held as a private-use
 * character while the markers are read, then put back.
 */
const ESCAPED = /\\([\\`*_{}[\]()#+\-.!|$~<>])/g;
const HELD = /[\uE000-\uE07F]/g;
const hold = (text: string) => text.replace(ESCAPED, (_m, ch: string) => String.fromCharCode(0xe000 + ch.charCodeAt(0)));
const restore = (text: string) => text.replace(HELD, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xe000));

/** Markers that only style text: links become their words, code its contents. */
function unwrap(text: string): string {
  return text
    .replace(/\[([^\]\n]+)\]\((?:[^)\s]+)\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}

/**
 * **bold** and __bold__, then *emphasis*. A lone star or underscore — "act_123",
 * "5 * 3", "a*b" — is text: emphasis needs a star on each side of a word, with
 * no space just inside either.
 */
export function parseInline(raw: string): Span[] {
  const text = unwrap(hold(raw));
  const out: Span[] = [];
  const push = (t: string, style: Omit<Span, "text"> = {}) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && Boolean(last.bold) === Boolean(style.bold) && Boolean(last.em) === Boolean(style.em)) last.text += t;
    else out.push({ text: t, ...style });
  };
  // "__bold__" only as a word of its own: inside a name ("FB__Leads__Dec") the underscores are the name's.
  const STRONG = /\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*|(?<![\p{L}\p{N}_])__(?=\S)([^_\n]+?)(?<=\S)__(?![\p{L}\p{N}_])/gu;
  const EM = /(^|[^\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])/g;
  const emphasis = (t: string, bold: boolean) => {
    let at = 0;
    for (const m of t.matchAll(EM)) {
      const start = m.index! + m[1].length;
      push(t.slice(at, start), bold ? { bold: true } : {});
      push(m[2], bold ? { bold: true, em: true } : { em: true });
      at = m.index! + m[0].length;
    }
    push(t.slice(at), bold ? { bold: true } : {});
  };
  let at = 0;
  for (const m of text.matchAll(STRONG)) {
    emphasis(text.slice(at, m.index!), false);
    emphasis(m[1] ?? m[2], true);
    at = m.index! + m[0].length;
  }
  emphasis(text.slice(at), false);
  return out.map((sp) => ({ ...sp, text: restore(sp.text) }));
}

/**
 * A table row's cells. A pipe written "\\|" is part of the cell, not a border:
 * campaign names such as "Leads New | Brand | 7 Sep" arrive escaped that way.
 */
function cells(row: string): string[] {
  const inner = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

export function parseAnswer(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    if (TABLE_ROW.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && (TABLE_ROW.test(lines[i]) || TABLE_RULE.test(lines[i]))) rows.push(lines[i++]);
      const ruleAt = rows.findIndex((r) => TABLE_RULE.test(r));
      const body = rows.filter((r) => !TABLE_RULE.test(r)).map((r) => cells(r).map(parseInline));
      const headed = ruleAt === 1;
      blocks.push({ kind: "table", head: headed ? body[0] : null, rows: headed ? body.slice(1) : body });
      continue;
    }

    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = Boolean(numbered);
      const items: string[] = [];
      const start = numbered ? Number(numbered[1]) : 1;
      while (i < lines.length && lines[i].trim()) {
        const b = BULLET.exec(lines[i]);
        const n = b ? null : NUMBERED.exec(lines[i]);
        const item = ordered ? n : b;
        if (item) items.push(ordered ? item[2] : item[1]);
        // A wrapped line belongs to the item above; a list of the other kind starts afresh.
        else if ((ordered ? b : n) || TABLE_ROW.test(lines[i])) break;
        else items[items.length - 1] += ` ${lines[i].trim()}`;
        i++;
      }
      blocks.push(
        ordered
          ? { kind: "ol", start, items: items.map(parseInline) }
          : { kind: "ul", items: items.map(parseInline) },
      );
      continue;
    }

    const para: Span[][] = [];
    while (i < lines.length && lines[i].trim() && !TABLE_ROW.test(lines[i]) && !BULLET.test(lines[i]) && !NUMBERED.test(lines[i])) {
      const heading = HEADING.exec(lines[i]);
      // A heading is not allowed, but if one comes it reads as a bold line, not "## …".
      para.push(heading ? parseInline(heading[1]).map((s) => ({ ...s, bold: true as const })) : parseInline(lines[i]));
      i++;
    }
    blocks.push({ kind: "p", lines: para });
  }
  return blocks;
}

/** The answer without its markers — for a screen reader, which should not read out stars. */
export function plainAnswer(md: string): string {
  const text = (spans: Span[]) => spans.map((s) => s.text).join("");
  return parseAnswer(md)
    .map((b) => {
      switch (b.kind) {
        case "p":
          return b.lines.map(text).join(" ");
        case "ul":
        case "ol":
          return b.items.map(text).join(". ");
        case "table":
          return [...(b.head ? [b.head] : []), ...b.rows].map((r) => r.map(text).join(", ")).join(". ");
      }
    })
    .join(" ");
}
