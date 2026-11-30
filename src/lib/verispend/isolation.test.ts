import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

/**
 * 🔴 Verispend billing and Reflexion's billing never touch each other.
 *
 * Both will run against one live Stripe account. Reflexion is billed by
 * `src/lib/billing.ts` with `STRIPE_SECRET_KEY` — a LIVE key — on the
 * subscription tagged `gg_agency_id`, and its cron fails on any tagged
 * subscription without its per-client price. So Verispend must never read that
 * key (directly, or through the helpers that read it for you), never write that
 * tag or price, and never import that module; and the reverse.
 *
 * And no agency that existed before Verispend may ever get an `agency_billing`
 * row — no row is what keeps Reflexion and Growth Guild exempt from every
 * gate — so only sign-up inserts one.
 *
 * Read from source, with the TypeScript parser: comments are explanation, not
 * code, so a comment saying "never STRIPE_SECRET_KEY" is fine and a string or
 * identifier is not.
 */

const ROOT = process.cwd();

/** Repo-relative, forward slashes. */
const rel = (p: string) => relative(ROOT, p).split(sep).join("/");

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(c|m)?tsx?$/.test(entry)) out.push(p);
  }
  return out;
}

const isTest = (f: string) => /\.test\.tsx?$/.test(f);
/** The in-memory Stripe for tests and the local fake server: it has to name what it refuses. */
const isFake = (f: string) => rel(f).split("/").includes("__fake__");

/** Every place Verispend code lives (§8 of the design). */
const VERISPEND_DIRS = [
  "src/lib/verispend",
  "src/app/billing",
  "src/app/api/agency/billing",
  "src/app/api/webhooks/stripe",
  "src/app/api/cron/verispend",
  "src/components/billing",
];

const VERISPEND_FILES = [
  ...VERISPEND_DIRS.flatMap((d) => walk(join(ROOT, d))),
  ...walk(join(ROOT, "scripts")).filter((f) => /^scripts\/verispend-[^/]*\.ts$/.test(rel(f))),
].filter((f) => !isTest(f));

/** Every source file in the app and its scripts, tests aside. */
const ALL_FILES = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "scripts"))].filter((f) => !isTest(f));

const parsed = new Map<string, ts.SourceFile>();
function parse(file: string): ts.SourceFile {
  let sf = parsed.get(file);
  if (!sf) {
    const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, kind);
    parsed.set(file, sf);
  }
  return sf;
}

/** The file with every comment removed: what runs, not what explains it. */
function code(file: string): string {
  return ts.createPrinter({ removeComments: true }).printFile(parse(file));
}

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (c) => visit(c, fn));
}

/** Every module a file imports, re-exports, `import()`s or `require()`s. */
function moduleSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  visit(sf, (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      out.push(n.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(n) &&
      n.arguments.length > 0 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      out.push(n.arguments[0].text);
    }
  });
  return out;
}

/** "@/lib/billing" and "../billing" alike become "src/lib/billing"; packages stay as written. */
function resolveModule(file: string, spec: string): string {
  let p: string;
  if (spec.startsWith("@/")) p = join(ROOT, "src", spec.slice(2));
  else if (spec.startsWith(".")) p = resolve(dirname(file), spec);
  else return spec;
  return rel(p)
    .replace(/\.(c|m)?(t|j)sx?$/, "")
    .replace(/\/index$/, "");
}

/** Text that would reach Stripe or the environment, as code — not comments. */
const REFLEXION_KEY = [/(?<!VERISPEND_)STRIPE_SECRET_KEY/, "STRIPE_SECRET_KEY (Reflexion's live key)"] as const;
const FORBIDDEN_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  REFLEXION_KEY,
  [/gg_agency_id/, "gg_agency_id (the tag on Reflexion's subscription)"],
  [/gg_dashboard_per_client_monthly_usd/, "Reflexion's per-client lookup key"],
  [/\bAGENCY_METADATA_KEY\b/, "AGENCY_METADATA_KEY (Reflexion's tag)"],
  [/\bPER_CLIENT_PRICE_LOOKUP_KEY\b/, "PER_CLIENT_PRICE_LOOKUP_KEY (Reflexion's price)"],
  [/payment_method_types/, "payment_method_types (a 400 since 2026-09-30.endive)"],
];

/** What a Verispend file must never do, beyond its text. */
function structuralViolations(file: string): string[] {
  const sf = parse(file);
  const found: string[] = [];
  for (const spec of moduleSpecifiers(sf)) {
    if (resolveModule(file, spec) === "src/lib/billing") found.push(`imports ${spec} (Reflexion's billing)`);
  }
  visit(sf, (n) => {
    // These two read STRIPE_SECRET_KEY themselves: Verispend calls the *With forms with its own key.
    if (ts.isIdentifier(n) && (n.text === "stripeRequest" || n.text === "stripeList")) {
      found.push(`uses ${n.text} (it reads STRIPE_SECRET_KEY)`);
    }
    // With no argument it falls back to STRIPE_SECRET_KEY.
    if (ts.isCallExpression(n) && /(^|\.)stripeKeyMode$/.test(n.expression.getText(sf)) && n.arguments.length === 0) {
      found.push("calls stripeKeyMode() without a key (it falls back to STRIPE_SECRET_KEY)");
    }
  });
  return found;
}

describe("🔴 Verispend never reaches Reflexion's billing", () => {
  it("scans the files it claims to", () => {
    const files = VERISPEND_FILES.map(rel);
    for (const f of [
      "src/lib/verispend/config.ts",
      "src/lib/verispend/verispend-shared.ts",
      "src/lib/verispend/store.ts",
      "src/lib/verispend/access.ts",
    ]) {
      expect(files).toContain(f);
    }
    expect(files.some((f) => f.endsWith(".test.ts"))).toBe(false);
  });

  it("no Verispend file reads STRIPE_SECRET_KEY, or names Reflexion's tag, price or module", () => {
    const violations: string[] = [];
    for (const file of VERISPEND_FILES) {
      const text = code(file);
      // The fake Stripe answers payment_method_types with a 400, as Stripe does, so it may name it.
      const rules = isFake(file) ? [REFLEXION_KEY] : FORBIDDEN_TEXT;
      for (const [re, what] of rules) if (re.test(text)) violations.push(`${rel(file)}: ${what}`);
      for (const v of structuralViolations(file)) violations.push(`${rel(file)}: ${v}`);
    }
    expect(violations).toEqual([]);
  });

  it("the comment-blind reading really is blind only to comments", () => {
    // Proves the scan above would catch a real use, rather than passing on a
    // printer that dropped everything.
    const probe = ts.createSourceFile(
      "probe.ts",
      `// STRIPE_SECRET_KEY in a comment\nconst a = process.env.STRIPE_SECRET_KEY; /* gg_agency_id */ const b = "VERISPEND_STRIPE_SECRET_KEY";`,
      ts.ScriptTarget.Latest,
      true,
    );
    const text = ts.createPrinter({ removeComments: true }).printFile(probe);
    expect(text.match(/(?<!VERISPEND_)STRIPE_SECRET_KEY/g)).toHaveLength(1);
    expect(text).not.toContain("gg_agency_id");
    expect(text).toContain("VERISPEND_STRIPE_SECRET_KEY");
  });

  it("in reverse: Reflexion's billing, its cron and its setup script never mention Verispend", () => {
    for (const f of ["src/lib/billing.ts", "src/app/api/cron/billing/route.ts", "scripts/billing-setup.ts"]) {
      const file = join(ROOT, f);
      expect(existsSync(file), f).toBe(true);
      expect(readFileSync(file, "utf8"), f).not.toMatch(/verispend/i);
    }
  });

  it("the fake Stripe is reachable only from tests and scripts, never from the app", () => {
    const violations: string[] = [];
    for (const file of ALL_FILES) {
      if (isFake(file) || rel(file).startsWith("scripts/")) continue;
      if (!readFileSync(file, "utf8").includes("__fake__")) continue;
      for (const spec of moduleSpecifiers(parse(file))) {
        if (resolveModule(file, spec).split("/").includes("__fake__")) violations.push(`${rel(file)} imports ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("🔴 only sign-up gives an agency an agency_billing row", () => {
  const SIGNUP = "src/app/api/auth/signup/route.ts";
  const MAY_INSERT = new Set([SIGNUP, "src/lib/verispend/store.ts"]);

  /** `.insert(agencyBilling)` (or an alias of it) and `INSERT INTO agency_billing` in any string. */
  function insertsInto(file: string): ts.CallExpression[] {
    const sf = parse(file);
    const names = new Set(["agencyBilling"]);
    visit(sf, (n) => {
      if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === "agencyBilling") names.add(n.name.text);
    });
    const found: ts.CallExpression[] = [];
    visit(sf, (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "insert" &&
        n.arguments.length === 1
      ) {
        const arg = n.arguments[0];
        const table = ts.isPropertyAccessExpression(arg) ? arg.name.text : arg.getText(sf);
        if (names.has(table) || table === "agencyBilling") found.push(n);
      }
      if (
        (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) &&
        /insert\s+into\s+(?:"?public"?\.)?"?agency_billing\b/i.test(n.text)
      ) {
        found.push(n as unknown as ts.CallExpression);
      }
    });
    return found;
  }

  it("no file but sign-up and the store inserts one", () => {
    const inserting = ALL_FILES.filter((f) => /agencyBilling|agency_billing/.test(readFileSync(f, "utf8")))
      .filter((f) => insertsInto(f).length > 0)
      .map(rel);
    expect(inserting.filter((f) => !MAY_INSERT.has(f))).toEqual([]);
    expect(inserting).toContain(SIGNUP);
  });

  it("sign-up inserts it once, inside its transaction, on the transaction, after the owner, and awaits it", () => {
    const sf = parse(join(ROOT, SIGNUP));
    let tx: ts.CallExpression | undefined;
    const inserts = new Map<string, ts.CallExpression[]>();
    visit(sf, (n) => {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
      if (n.expression.name.text === "transaction" && n.expression.expression.getText(sf) === "db") tx = n;
      if (n.expression.name.text === "insert" && n.arguments.length === 1) {
        const table = n.arguments[0].getText(sf);
        inserts.set(table, [...(inserts.get(table) ?? []), n]);
      }
    });

    expect(tx, "db.transaction(").toBeDefined();
    const callback = tx!.arguments[0];
    expect(callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))).toBe(true);
    const txName = (callback as ts.ArrowFunction).parameters[0].name.getText(sf);
    const inside = (n: ts.Node) => n.getStart(sf) >= callback.getStart(sf) && n.getEnd() <= callback.getEnd();

    const [agency] = inserts.get("agencies") ?? [];
    const [user] = inserts.get("users") ?? [];
    const billing = inserts.get("agencyBilling") ?? [];
    expect(billing).toHaveLength(1);
    const [row] = billing;
    for (const n of [agency, user, row]) expect(n && inside(n)).toBe(true);
    expect(user.getStart(sf)).toBeGreaterThan(agency.getStart(sf));
    expect(row.getStart(sf)).toBeGreaterThan(user.getStart(sf));

    // On the transaction's handle: `db.insert` there would commit on its own.
    expect((row.expression as ts.PropertyAccessExpression).expression.getText(sf)).toBe(txName);

    // Awaited, or the transaction could commit before it runs and a failure
    // would never roll the agency back.
    let top: ts.Node = row;
    while (
      ts.isPropertyAccessExpression(top.parent) ||
      (ts.isCallExpression(top.parent) && top.parent.expression === top)
    ) {
      top = top.parent;
    }
    expect(ts.isAwaitExpression(top.parent)).toBe(true);

    // For the new agency, owned by the person who signed up. Everything else
    // is the table's default: status 'needs_plan', nothing from Stripe.
    const written = top.getText(sf);
    expect(written).toMatch(/agencyId:\s*agency\.id\b/);
    expect(written).toMatch(/ownerUserId:\s*user\.id\b/);
    expect(written).not.toMatch(/status:/);
  });
});
