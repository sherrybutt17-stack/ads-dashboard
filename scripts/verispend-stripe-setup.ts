/**
 * Sets up Verispend billing in Stripe: the three plans, the AI-run meter and
 * prices, the waived setup fee, the customer-portal settings and the webhook
 * endpoint. Safe to run again: it finds each object before making it.
 *
 * Run from this folder (any worktree next to ads-dashboard):
 *
 *   npx tsx --tsconfig tsconfig.json scripts/verispend-stripe-setup.ts            dry run, changes nothing
 *   npx tsx --tsconfig tsconfig.json scripts/verispend-stripe-setup.ts --yes      makes what is missing
 *   npx tsx --tsconfig tsconfig.json scripts/verispend-stripe-setup.ts --simulate sandbox checks, then cleans up
 *
 * The key: VERISPEND_STRIPE_SETUP_KEY, else VERISPEND_STRIPE_SECRET_KEY. If one
 * is already set in the terminal it is used and no file is read. Otherwise the
 * script reads ../ads-dashboard/.env (found from this file's own folder, or
 * --env=<path>) and takes ONLY those two lines from it — nothing else in that
 * file (it holds production credentials) enters this process. The key itself
 * is never printed.
 *
 * All the logic is in src/lib/verispend/setup.ts, where it is tested.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  SETUP_USAGE,
  describeSetupError,
  parseSetupArgs,
  resolveSetupKey,
  runSetup,
  setupCallConfig,
} from "../src/lib/verispend/setup";

const here = typeof __dirname === "string" ? __dirname : path.dirname(path.resolve(process.argv[1] ?? "."));
const DEFAULT_ENV = path.resolve(here, "..", "..", "ads-dashboard", ".env");

async function main(): Promise<number> {
  const parsed = parseSetupArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error(SETUP_USAGE);
    return 1;
  }
  const { flags } = parsed;
  const envPath = flags.envPath ? path.resolve(flags.envPath) : DEFAULT_ENV;
  const shownPath = flags.envPath ? envPath : "ads-dashboard/.env";

  let fileFound = false;
  const found = resolveSetupKey({
    env: {
      setupKey: process.env.VERISPEND_STRIPE_SETUP_KEY,
      secretKey: process.env.VERISPEND_STRIPE_SECRET_KEY,
    },
    readFile: () => {
      try {
        const text = readFileSync(envPath, "utf8");
        fileFound = true;
        return text;
      } catch {
        return null;
      }
    },
  });

  if (!found) {
    console.error("No Stripe key found, so nothing was done.");
    console.error(
      fileFound
        ? `${shownPath} has no VERISPEND_STRIPE_SECRET_KEY line.`
        : `There is no file at ${envPath}.`,
    );
    console.error("Add this line to ads-dashboard/.env, save the file, and run this again:");
    console.error("  VERISPEND_STRIPE_SECRET_KEY=<the Secret key from Stripe → Developers → API keys, in test mode>");
    return 1;
  }

  console.log(`Using ${found.from}${found.inFile ? ` from ${shownPath}` : " from this terminal"}.`);
  const { cfg, ignoredApiBase } = setupCallConfig(found.key, process.env.VERISPEND_STRIPE_API_BASE);
  if (ignoredApiBase) {
    console.log("VERISPEND_STRIPE_API_BASE is ignored: it only works with a test key and a localhost address.");
  }

  const result = await runSetup(cfg, flags, (line) => console.log(line));
  return result.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(describeSetupError(err));
    process.exit(1);
  });
