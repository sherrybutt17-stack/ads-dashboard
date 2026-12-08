/**
 * Takes email addresses and phone numbers out of a question before it is sent
 * to the model or stored.
 *
 * Nothing about a lead is ever given to the AI by the app — the figures come
 * from `buildBrief`, which holds counts and money only. The one way a lead's
 * details could still reach it is a teammate typing or pasting them into the
 * question ("why didn't jane@example.com book?"). Ask cannot answer that
 * anyway; this makes sure the address never leaves.
 *
 * Names cannot be told apart from campaign names by a pattern, so they are not
 * attempted; the page asks people not to type one, and the system prompt tells
 * the model never to discuss individuals.
 *
 * 🔴 Careful with figures: "$1,234.56", "12.5%", "2026-11-04", "3-4 leads",
 * "10000–20000" and "act_123456789012345" are things someone may ask about and
 * must survive.
 */

// Letters and marks in any alphabet, and the straight or curly apostrophe some
// addresses carry ("mary.o'connor", which a phone's keyboard curls).
const EMAIL = /[\p{L}\p{M}\p{N}._%+'’-]+@[\p{L}\p{M}\p{N}.-]+\.[\p{L}\p{M}]{2,}/giu;

/*
 * What may sit between a phone number's digits: spaces of every kind (thin,
 * no-break and figure spaces included — never a newline or a tab, so a pasted
 * list keeps one number per line), dots, brackets, hyphens, and the
 * typographic dashes and minus a number picks up when copied from a web page
 * or a document. '/' is deliberately absent: it would take US date ranges
 * ("11/4/26-12/3/26").
 */
const SEP = "[\\p{Zs}().\\-\\u2010-\\u2015\\u2212]";
/** An extension: "x12", " ext 12", "Ext.12". */
const EXT = "(?:\\s?(?:[xX]|[eE][xX][tT]\\.?)\\s?\\d{1,6})";

/*
 * A run of digits with those separators between them, matched broadly and
 * then judged by `looksLikePhone`. It may not start straight after a word
 * character or a currency sign, nor inside a figure ("$5.1234567890",
 * "1,234,567,890"); it MAY start after an abbreviation's full stop
 * ("Tel.512-555-0147"). '_' is a word character, which keeps ad account ids
 * ("act_123456789012345") whole.
 */
const PHONE_CANDIDATE = new RegExp(
  // A comma only stops a match inside a thousands-grouped figure ("1,234,567"):
  // 1–3 digits before it that do not end a date, a decimal or a longer number.
  // After any other comma — a pasted list, a CSV row — a phone is still a phone.
  `(?<![\\w$£€]|\\d\\.|(?<![\\d\\-./:])\\d{1,3},)\\+?\\(?\\d(?:${SEP}*\\d){7,}${EXT}?(?![\\w%])`,
  "gu",
);

/*
 * The shapes people write a single number in, for picking phones out of a run
 * too long to be one ("512-555-0147 512-555-0148"). North American, then
 * international with a country code.
 */
const D = `${SEP}?`;
const STRICT_PHONE = new RegExp(
  `(?<!\\d)(?:(?:\\+\\d{1,3}|1)${D})?(?:\\(\\d{3}\\)|\\d{3})${D}\\d{3}${D}\\d{4}${EXT}?(?!\\d)` +
    `|(?<!\\d)\\+\\d{1,3}(?:${D}\\d{2,6}){2,4}${EXT}?(?!\\d)`,
  "gu",
);

const TRAILING_EXT = new RegExp(`${EXT}$`, "u");

function looksLikePhone(match: string): boolean {
  const value = match.trim();
  const core = value.replace(TRAILING_EXT, "");
  // The extension's digits are not the number's: "+44 20 7946 0958x1234" is a phone.
  const digits = core.replace(/\D/g, "");
  if (digits.length < 9 || digits.length > 15) return false;
  // An ISO date, not a phone.
  if (/^\d{4}-\d{2}-\d{2}/.test(core)) return false;
  /*
   * One en dash, em dash or minus between two figures of the same shape is a
   * range — "10000–20000", "2026-10–2026-12", "4.11.2026–3.12.2026" — not a
   * phone. A number written with dashes all the way through, or with mixed
   * separators ("512-555–0147"), is still one.
   */
  const range = core.match(/^([\d.-]+)\s*[‒-―−]\s*([\d.-]+)$/);
  if (
    range &&
    range[1].replace(/\d+/g, "0") === range[2].replace(/\d+/g, "0") &&
    // A side long enough to be a phone is never a range end: "lead 1 – 5125550147".
    range[1].replace(/\D/g, "").length < 9 &&
    range[2].replace(/\D/g, "").length < 9
  ) {
    return false;
  }
  /*
   * Ten or more digits in a row is a phone number written without spaces. A
   * figure that long is written with commas ("1,234,567,890"), which this
   * never matches. Nine digits only count with a + or separators.
   */
  if (/^\d+$/.test(core)) return digits.length >= 10;
  return true;
}

export function scrubQuestion(question: string): { text: string; removed: number } {
  let removed = 0;
  const gone = () => {
    removed++;
    return "[phone removed]";
  };
  let text = question.replace(EMAIL, () => {
    removed++;
    return "[email removed]";
  });
  text = text.replace(PHONE_CANDIDATE, (m) => {
    if (looksLikePhone(m)) return gone();
    // Several numbers run together: take out each one shaped like a phone.
    if (m.replace(/\D/g, "").length > 15) return m.replace(STRICT_PHONE, gone);
    return m;
  });
  return { text: text.trim(), removed };
}
