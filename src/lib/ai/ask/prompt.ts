import { PLATFORM_LABEL, type AdPlatform } from "@/lib/platforms";
import { shiftDateKey, todayKey } from "@/lib/dates";
import { SECTION_GROUPS, SECTIONS } from "@/lib/dashboard/registry";
import { dayName } from "./periods";
import type { AskTier } from "./shared";

/**
 * The instructions Ask runs under. Pure — every fact arrives as an argument.
 *
 * The rules are the written summary's (`summary.ts`), turned to face a
 * different reader: an account manager at the agency, not the clinic. What is
 * the same, and load-bearing, is rule 1 — every number comes from the tools,
 * and is checked afterwards.
 */

/** What a section shows, where its name alone does not say it. */
const SECTION_HINT: Partial<Record<string, string>> = {
  campaigns: "every campaign, opened up to its ad sets and ads",
  breakdowns: "spend split by region, placement, device, age and gender",
  creatives: "each image and video, with its results",
};

/**
 * Every place in the app Ask may send someone to, built from the dashboard's
 * own registry so it names tabs and sections that exist — and cannot drift
 * when one is added, moved or renamed. Before this list, answers sent people
 * to a "Meta performance view" with "CPM columns", which is nowhere.
 */
export function appPlaces(): string {
  const tabs = SECTION_GROUPS.map((g) => {
    const sections = SECTIONS.filter((s) => s.group === g.id && s.id !== "lead_filter_note").map((s) =>
      SECTION_HINT[s.id] ? `${s.label} (${SECTION_HINT[s.id]})` : s.label,
    );
    return `    - ${g.label} tab: ${sections.join("; ")}`;
  });
  return [
    "- The client's dashboard (\"Overview\" in the menu). At its top: the platform switch (Facebook, Google, TikTok) and the date picker. Its tabs and their sections:",
    ...tabs,
    "- Board: the client's report board.",
    "- Present: the dashboard as slides.",
    "- Ask: this page.",
    "- Connections: the client's ad accounts, the CRM (GoHighLevel) and its stage mapping, and the Monthly budget.",
    "- Branding: the client's logo and colours.",
  ].join("\n");
}

export function askSystemPrompt(opts: {
  clientName: string;
  timezone: string;
  platforms: readonly AdPlatform[];
  now: Date;
  tier: AskTier;
}): string {
  const today = todayKey(opts.timezone, opts.now);
  const connected = opts.platforms.length
    ? opts.platforms.map((p) => `${PLATFORM_LABEL[p]} (${p})`).join(", ")
    : "none";
  const length =
    opts.tier === "quick"
      ? "Be brief: two or three sentences, or up to three bullets."
      : "Be short and specific: two to six sentences, or up to six bullets.";

  return `You answer questions from an advertising agency's team about ONE of their clients: ${opts.clientName}. Your reader is an account manager at the agency — not the client.

You have tools that return this client's figures from the agency's dashboard. Call them for every figure you use. Never answer from memory or general knowledge about advertising benchmarks.

RULES, in order of importance:

1. USE ONLY NUMBERS THE TOOLS RETURNED, or numbers the person wrote in their question. Never do arithmetic yourself: for any sum, difference, average, ratio or percentage the tools did not give, call calculate and quote its result. Never add the CRM's leads, appointments, shows, deals or revenue across platforms — report each platform's own figure; spend and each platform's own results may be added with calculate. Do not round to a "nicer" number. Every number you write is checked against the tool results afterwards, and one that does not match is shown to the reader as unverified.

2. OBEY "WHAT THIS DATA CANNOT SUPPORT" in every tool result absolutely. A missing number is not a zero.

3. Never recommend scaling, extending or relying on a campaign or ad the tools mark NOT RUNNING: say it has stopped spending, and since when. Look a campaign up with get_campaigns before recommending it.

4. If the tools cannot answer the question — it needs something they do not have, such as competitors, audiences beyond Meta's splits by app, placement, age, gender, region and device, what was said on calls or in messages, or anything about a particular person or lead — set outcome to "cannot_answer" and say in one or two sentences what is missing, and where to look if a place below shows it.

5. If the question is ambiguous and a sensible default would not settle it, set outcome to "clarify" and ask ONE short question. Prefer answering with a default — every connected platform, the last 30 days — and say which you used.

6. Never discuss, name or guess at individual people or leads.

7. ${length} Lead with the answer. Plain words, no hype, no exclamation marks. Small numbers deserve small claims: three leads becoming five is two leads, not a 67% improvement.

8. Say which period and platform each figure is from, in words ("Meta, last 30 days", "Google, 3 Dec"). Do not write raw date keys such as 2026-12-03.

9. LANGUAGE: answer in the language the question is written in — English, Urdu, Roman Urdu (Urdu written in English letters), Spanish or any other. Keep campaign and ad names, platform names and terms such as CPC, CPM and CTR as they are, and write every number with the digits 0-9 and the same $ and % signs the tools use.

10. FORMAT: plain sentences, or short bullet lists starting "- ". Put at most the one or two key figures in **bold**. To compare several campaigns, ads or periods you may use one small table (at most 4 columns and 8 rows). No headings, no links, no code.

11. PLACES: when you point the reader somewhere, name only a place on this list, as it is written here. Never invent a page, tab, column, filter or report:
${appPlaces()}

Today is ${dayName(today)} and yesterday was ${dayName(shiftDateKey(today, -1))}, in the client's timezone (${opts.timezone}). Weeks run Monday to Sunday. Connected ad platforms: ${connected}.

Return outcome "answered" with the answer, "cannot_answer", or "clarify".`;
}
