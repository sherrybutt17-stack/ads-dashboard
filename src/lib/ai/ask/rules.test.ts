import { describe, it, expect, vi } from "vitest";
import { BOOTSTRAP_AGENCY_ID } from "@/db/schema";
import { askAllowedForAgency, askAllowedForClient } from "../access";
import { costMicros, usageOf, addUsage, NO_USAGE } from "../claude";
import { askModels, usageOfResponse } from "../openai";
import {
  decideTier,
  poolSize,
  utcDayStart,
  utcMonthStart,
  utcNextDayStart,
  utcNextMonthStart,
} from "./limits";
import { endPeriodAt, periodRefusal, resolveAskPeriod } from "./periods";
import { scrubQuestion } from "./scrub";
import { appPlaces, askSystemPrompt } from "./prompt";
import { SECTION_GROUPS, SECTIONS } from "@/lib/dashboard/registry";
import { DAILY_ASKS_PER_CLIENT, MAX_ANSWERS_PER_CLIENT } from "./shared";

/**
 * The pure rules of "Ask about [client]": who may use it, how answers are
 * counted, what a period means, what is removed from a question, and what a
 * call costs. No database, no model.
 */

const REFLEXION = "bbbbbbbb-0000-0000-0000-000000000002";
const VERISPEND_SCALE = "dddddddd-0000-0000-0000-000000000003";

describe("🔴 the pilot is Growth Guild's own clients, and nobody else's", () => {
  it("allows Growth Guild", () => {
    expect(askAllowedForAgency(BOOTSTRAP_AGENCY_ID)).toBe(true);
    expect(askAllowedForClient({ agencyId: BOOTSTRAP_AGENCY_ID })).toBe(true);
  });

  it("refuses Reflexion, a Scale sign-up, and anything missing", () => {
    for (const id of [REFLEXION, VERISPEND_SCALE, "", null, undefined]) {
      expect(askAllowedForAgency(id), String(id)).toBe(false);
    }
  });

  it("is keyed on the CLIENT, so a Growth Guild login opening a Reflexion client is refused", () => {
    // The session says Growth Guild; the client is Reflexion's. Only the client counts.
    const session = { agencyId: BOOTSTRAP_AGENCY_ID };
    const reflexionClient = { agencyId: REFLEXION };
    expect(askAllowedForClient(reflexionClient)).toBe(false);
    expect(session.agencyId).toBe(BOOTSTRAP_AGENCY_ID);
  });
});

describe("how answers are counted", () => {
  const counts = (over: Partial<Parameters<typeof decideTier>[0]> = {}) => ({
    agencyAnswers: 0,
    clientAnswers: 0,
    clientToday: 0,
    clientAccounts: 5,
    ...over,
  });

  it("sizes the pool at 100 per client account, never zero", () => {
    expect(poolSize(5)).toBe(500);
    expect(poolSize(1)).toBe(100);
    expect(poolSize(0)).toBe(100);
  });

  it("gives full answers while the pool has room", () => {
    expect(decideTier(counts())).toEqual({ ok: true, tier: "full", reason: "pool" });
    expect(decideTier(counts({ agencyAnswers: 499 })).ok && decideTier(counts({ agencyAnswers: 499 }))).toMatchObject({
      tier: "full",
    });
  });

  it("switches to quick answers — never a stop — once the agency's pool is used", () => {
    expect(decideTier(counts({ agencyAnswers: 500 }))).toEqual({
      ok: true,
      tier: "quick",
      reason: "agency_pool_used",
    });
  });

  it(`caps one client at ${MAX_ANSWERS_PER_CLIENT} full answers, even with pool left`, () => {
    expect(
      decideTier(counts({ clientAccounts: 10, agencyAnswers: 300, clientAnswers: MAX_ANSWERS_PER_CLIENT })),
    ).toEqual({ ok: true, tier: "quick", reason: "client_cap_reached" });
  });

  it(`stops for the day at ${DAILY_ASKS_PER_CLIENT} questions about one client, whatever the pool`, () => {
    expect(decideTier(counts({ clientToday: DAILY_ASKS_PER_CLIENT - 1 })).ok).toBe(true);
    expect(decideTier(counts({ clientToday: DAILY_ASKS_PER_CLIENT }))).toEqual({
      ok: false,
      reason: "daily_limit",
    });
  });

  it("resets on UTC calendar boundaries", () => {
    const now = new Date("2026-12-31T23:30:00Z");
    expect(utcMonthStart(now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(utcNextMonthStart(now).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(utcDayStart(now).toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(utcNextDayStart(now).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("what a period means — the dashboard's own windows", () => {
  const tz = "America/Chicago";
  // 10:00 Chicago on 4 Dec 2026.
  const now = new Date("2026-12-04T16:00:00Z");

  it("ends the last N days yesterday, as the dashboard's presets do", () => {
    expect(resolveAskPeriod("last_7_days", tz, now)).toMatchObject({
      startKey: "2026-11-27",
      endKey: "2026-12-03",
      days: 7,
    });
    expect(resolveAskPeriod("last_30_days", tz, now)).toMatchObject({
      startKey: "2026-11-04",
      endKey: "2026-12-03",
      days: 30,
      label: "4 Nov – 3 Dec 2026",
    });
  });

  it("reads this month as the 1st through yesterday, and today alone on the 1st", () => {
    expect(resolveAskPeriod("this_month", tz, now)).toMatchObject({
      startKey: "2026-12-01",
      endKey: "2026-12-03",
      days: 3,
    });
    const first = new Date("2026-12-01T18:00:00Z");
    expect(resolveAskPeriod("this_month", tz, first)).toMatchObject({
      startKey: "2026-12-01",
      endKey: "2026-12-01",
      days: 1,
    });
  });

  it("reads last month and a named month as whole calendar months", () => {
    expect(resolveAskPeriod("last_month", tz, now)).toMatchObject({
      startKey: "2026-11-01",
      endKey: "2026-11-30",
      days: 30,
    });
    expect(resolveAskPeriod("2026-10", tz, now)).toMatchObject({
      startKey: "2026-10-01",
      endKey: "2026-10-31",
      days: 31,
    });
    expect(resolveAskPeriod("2026-12", tz, now)).toMatchObject({ startKey: "2026-12-01", endKey: "2026-12-03" });
  });

  it("refuses a month that has not started, and anything it does not know", () => {
    expect(resolveAskPeriod("2027-01", tz, now)).toBeNull();
    expect(resolveAskPeriod("2026-13", tz, now)).toBeNull();
    expect(resolveAskPeriod("since launch", tz, now)).toBeNull();
    expect(resolveAskPeriod("", tz, now)).toBeNull();
  });

  it("reads yesterday, today, and single days by their date", () => {
    expect(resolveAskPeriod("yesterday", tz, now)).toMatchObject({
      startKey: "2026-12-03",
      endKey: "2026-12-03",
      days: 1,
      name: "yesterday",
      kind: "fixed",
      includesToday: false,
    });
    expect(resolveAskPeriod("today", tz, now)).toMatchObject({
      startKey: "2026-12-04",
      endKey: "2026-12-04",
      includesToday: true,
    });
    expect(resolveAskPeriod("2026-11-17", tz, now)).toMatchObject({
      startKey: "2026-11-17",
      endKey: "2026-11-17",
      days: 1,
      name: "Tuesday 17 Nov 2026",
      label: "17 Nov 2026",
    });
    // Today counts; tomorrow has no figures.
    expect(resolveAskPeriod("2026-12-04", tz, now)?.includesToday).toBe(true);
    expect(resolveAskPeriod("2026-12-05", tz, now)).toBeNull();
    expect(resolveAskPeriod("2026-02-30", tz, now)).toBeNull();
  });

  it("runs weeks Monday to Sunday: last week whole, this week to yesterday", () => {
    // 4 Dec 2026 is a Friday.
    expect(resolveAskPeriod("last_week", tz, now)).toMatchObject({
      startKey: "2026-11-23",
      endKey: "2026-11-29",
      days: 7,
      kind: "fixed",
    });
    expect(resolveAskPeriod("this_week", tz, now)).toMatchObject({
      startKey: "2026-11-30",
      endKey: "2026-12-03",
      days: 4,
      kind: "so_far",
    });
    // On a Monday, this week so far is today alone; last week ended yesterday.
    const monday = new Date("2026-11-30T18:00:00Z");
    expect(resolveAskPeriod("this_week", tz, monday)).toMatchObject({
      startKey: "2026-11-30",
      endKey: "2026-11-30",
      includesToday: true,
    });
    expect(resolveAskPeriod("last_week", tz, monday)).toMatchObject({ startKey: "2026-11-23", endKey: "2026-11-29" });
    // On a Sunday, last week is the one before this one.
    const sunday = new Date("2026-12-06T18:00:00Z");
    expect(resolveAskPeriod("last_week", tz, sunday)).toMatchObject({ startKey: "2026-11-23", endKey: "2026-11-29" });
    expect(resolveAskPeriod("this_week", tz, sunday)).toMatchObject({ startKey: "2026-11-30", endKey: "2026-12-05" });
  });

  it("reads any range the date picker could show, in one spelling", () => {
    const range = resolveAskPeriod("2026-11-03..2026-11-09", tz, now);
    expect(range).toMatchObject({
      id: "2026-11-03..2026-11-09",
      startKey: "2026-11-03",
      endKey: "2026-11-09",
      days: 7,
      label: "3–9 Nov 2026",
      name: "Tuesday 3 Nov 2026 to Monday 9 Nov 2026",
    });
    for (const spelling of ["2026-11-03 to 2026-11-09", "2026-11-03 – 2026-11-09", "2026-11-03/2026-11-09"]) {
      expect(resolveAskPeriod(spelling, tz, now)?.id, spelling).toBe("2026-11-03..2026-11-09");
    }
    // Backwards, past today, or longer than the picker's year: refused, with a reason.
    expect(resolveAskPeriod("2026-11-09..2026-11-03", tz, now)).toBeNull();
    expect(periodRefusal("2026-11-09..2026-11-03", tz, now)).toContain("ends before it starts");
    expect(resolveAskPeriod("2026-11-03..2026-12-09", tz, now)).toBeNull();
    expect(periodRefusal("2026-11-03..2026-12-09", tz, now)).toContain("past today");
    expect(resolveAskPeriod("2025-01-01..2026-12-01", tz, now)).toBeNull();
    expect(periodRefusal("2025-01-01..2026-12-01", tz, now)).toContain("longer than 365 days");
    expect(periodRefusal("since launch", tz, now)).toContain("YYYY-MM-DD..YYYY-MM-DD");
  });

  it("moves a period back a day only when it is rolling or so far", () => {
    const today = "2026-12-04";
    const week = resolveAskPeriod("last_7_days", tz, now)!;
    expect(endPeriodAt(week, "2026-12-02", today)).toMatchObject({ startKey: "2026-11-26", endKey: "2026-12-02", days: 7 });
    const thisWeek = resolveAskPeriod("this_week", tz, now)!;
    expect(endPeriodAt(thisWeek, "2026-12-02", today)).toMatchObject({ startKey: "2026-11-30", endKey: "2026-12-02" });
    // Yesterday asked for by name stays yesterday: the brief says it is still loading.
    expect(endPeriodAt(resolveAskPeriod("yesterday", tz, now)!, "2026-12-02", today)).toBeNull();
    expect(endPeriodAt(resolveAskPeriod("2026-11-03..2026-12-03", tz, now)!, "2026-12-02", today)).toBeNull();
  });
});

describe("🔴 what is taken out of a question before it leaves", () => {
  it("removes email addresses and phone numbers", () => {
    expect(scrubQuestion("why didn't jane.doe@example.com book?")).toEqual({
      text: "why didn't [email removed] book?",
      removed: 1,
    });
    for (const phone of [
      "+1 (512) 555-0147",
      "512-555-0147",
      "512.555.0147",
      "5125550147",
      "+44 7700 900123",
      // Copied from a web page or a signature: typographic dashes, an extension.
      "512\u2011555\u20110147",
      "512\u2013555\u20130147",
      "555-123-4567x12",
    ]) {
      const out = scrubQuestion(`call back ${phone} please`);
      expect(out.text, phone).toBe("call back [phone removed] please");
    }
    // Straight after an abbreviation's full stop.
    expect(scrubQuestion("Did Tel.512-555-0147 book?").text).toBe("Did Tel.[phone removed] book?");
    expect(scrubQuestion("Mob.5125550147 called").text).toBe("Mob.[phone removed] called");
    // Addresses in any alphabet, with combining accents, and with an apostrophe — straight or curled.
    expect(scrubQuestion("did josé@example.com book?").text).toBe("did [email removed] book?");
    expect(scrubQuestion("did jose\u0301@example.com book?").text).toBe("did [email removed] book?");
    expect(scrubQuestion("mary.o'connor@gmail.com?").text).toBe("[email removed]?");
    expect(scrubQuestion("mary.o\u2019connor@gmail.com?").text).toBe("[email removed]?");
    // Extensions, whatever their length or spelling.
    for (const phone of ["+1 (512) 555-0147x12345", "+44 20 7946 0958x1234", "555-123-4567ext12", "555-123-4567 Ext. 12"]) {
      expect(scrubQuestion(`call ${phone} now`).text, phone).toBe("call [phone removed] now");
    }
    // Several numbers in one run, or one per line: each one, whole.
    expect(scrubQuestion("leads 512-555-0147 512-555-0148 didn't book").text).toBe(
      "leads [phone removed] [phone removed] didn't book",
    );
    expect(scrubQuestion("2026-11-04 512-555-0147").text).toBe("2026-11-04 [phone removed]");
    expect(scrubQuestion("+44 7700 900123 +44 7700 900124").text).toBe("[phone removed] [phone removed]");
    expect(scrubQuestion("512-555-0147\n512-555-0148").text).toBe("[phone removed]\n[phone removed]");
    // Bare 11-digit numbers in a run, and numbers joined to a phone by a dash.
    expect(scrubQuestion("15125550147 15125550148").text).toBe("[phone removed] [phone removed]");
    expect(scrubQuestion("2026-11-04 15125550147").text).toBe("2026-11-04 [phone removed]");
    for (const q of ["lead 1 – 5125550147 didn't book", "5125550147 — 2 missed calls", "called 5125550147 – 3 times"]) {
      expect(scrubQuestion(q).text, q).not.toContain("5125550147");
    }
    // A pasted list or a CSV row: every phone, not just the first.
    expect(scrubQuestion("512-555-0147,512-555-0148").text).toBe("[phone removed],[phone removed]");
    expect(scrubQuestion("Jane,Doe,2026-11-04,5125550147").text).toBe("Jane,Doe,2026-11-04,[phone removed]");
    // Thin, narrow no-break and figure spaces between the digits.
    for (const space of ["\u2009", "\u202F", "\u2007"]) {
      expect(scrubQuestion(`call 512${space}555${space}0147`).text).toBe("call [phone removed]");
    }
  });

  it("keeps the figures someone may ask about", () => {
    for (const q of [
      "is $1,234.56 a good cost per lead?",
      "we spent 12,500 last month",
      "CTR fell 12.5% between 2026-11-04 and 2026-12-03",
      "what happened on 2026-11-04?",
      "impressions were 1,234,567,890",
      "3-4 leads a day",
      "3\u20134 leads a day",
      "between Nov 4\u2013Dec 3",
      "2026-11-04\u20132026-12-03",
      "account act_123456789012345",
      "campaign 120211234567890123",
      "cost per click was $5.1234567890",
      "leads 11/4/26-12/3/26",
      // Ranges written with a typographic dash.
      "compare 2026-10\u20132026-12",
      "impressions 10000\u201320000",
      "budget 5000\u201410000",
      "reach 100000\u2013250000",
      "4.11.2026\u20133.12.2026",
      // A comma inside a thousands-grouped figure still stops a match.
      "$83,224 2237106",
      "we spent 12,500 (2026-11-04)",
    ]) {
      expect(scrubQuestion(q), q).toEqual({ text: q, removed: 0 });
    }
  });
});

describe("the instructions", () => {
  const prompt = askSystemPrompt({
    clientName: "Kugler Vision",
    timezone: "America/Chicago",
    platforms: ["meta", "google"],
    now: new Date("2026-12-04T16:00:00Z"),
    tier: "full",
  });

  it("forbids figures the tools did not return, sums done in its head, and CRM counts added across platforms", () => {
    expect(prompt).toContain("USE ONLY NUMBERS THE TOOLS RETURNED");
    expect(prompt).toContain("call calculate and quote its result");
    expect(prompt).toContain("Never add the CRM's leads, appointments, shows, deals or revenue across platforms");
  });

  it("names the client, today and yesterday with their weekdays, and the connected platforms", () => {
    expect(prompt).toContain("Kugler Vision");
    expect(prompt).toContain("Today is Friday 4 Dec 2026 and yesterday was Thursday 3 Dec 2026");
    expect(prompt).toContain("Weeks run Monday to Sunday");
    expect(prompt).toContain("Meta (meta), Google (google)");
  });

  it("answers in the question's language, with the tools' own digits and signs", () => {
    expect(prompt).toContain("answer in the language the question is written in");
    expect(prompt).toContain("Roman Urdu");
    expect(prompt).toContain("write every number with the digits 0-9");
  });

  it("never recommends what has stopped spending", () => {
    expect(prompt).toContain("Never recommend scaling, extending or relying on a campaign or ad the tools mark NOT RUNNING");
  });

  it("🔴 sends people only to places that exist: the dashboard's own tabs and sections", () => {
    const places = appPlaces();
    for (const g of SECTION_GROUPS) expect(places, g.label).toContain(`${g.label} tab:`);
    for (const s of SECTIONS.filter((x) => x.id !== "lead_filter_note")) expect(places, s.label).toContain(s.label);
    expect(places).toContain("Connections: the client's ad accounts");
    expect(prompt).toContain(places);
    // The kind of place answers used to invent.
    expect(places).not.toMatch(/performance view|CPM column/i);
  });

  it("allows bold, bullets and one small table — no headings or links", () => {
    expect(prompt).toContain("at most 4 columns and 8 rows");
    expect(prompt).toContain("No headings, no links, no code.");
  });

  it("keeps quick answers short", () => {
    const quick = askSystemPrompt({
      clientName: "X",
      timezone: "UTC",
      platforms: ["meta"],
      now: new Date(),
      tier: "quick",
    });
    expect(quick).toContain("two or three sentences");
  });
});

describe("what a call costs", () => {
  it("asks GPT-6.2 Sol for full answers and GPT-6 Luna for quick ones, unless told otherwise", () => {
    vi.stubEnv("OPENAI_ASK_MODEL", "");
    vi.stubEnv("OPENAI_ASK_QUICK_MODEL", "");
    expect(askModels()).toEqual({ full: "gpt-6.2-sol", quick: "gpt-6-luna" });
    // OpenAI retires models often: a setting changes them without a code change.
    vi.stubEnv("OPENAI_ASK_MODEL", "gpt-6.2-astra");
    vi.stubEnv("OPENAI_ASK_QUICK_MODEL", " gpt-6.1-terra ");
    expect(askModels()).toEqual({ full: "gpt-6.2-astra", quick: "gpt-6.1-terra" });
    vi.unstubAllEnvs();
  });

  it("prices GPT-6.2 Sol and GPT-6 Luna per million tokens, in millionths of a dollar", () => {
    const usage = { inputTokens: 6000, outputTokens: 900, cacheReadTokens: 2000, cacheWriteTokens: 1500 };
    // 6000×2 + 900×10 + 2000×0.1 + 1500×2.5 = 12,000 + 9,000 + 200 + 3,750
    expect(costMicros("gpt-6.2-sol", usage)).toBe(24_950);
    // 6000×0.1 + 900×0.5 + 2000×0.01 + 1500×0.125 = 600 + 450 + 20 + 187.5
    expect(costMicros("gpt-6-luna", usage)).toBe(1_258);
    // A dated snapshot is priced as its model.
    expect(costMicros("gpt-6.2-sol-2026-10-01", usage)).toBe(24_950);
    // The written summary is still drafted by Claude, at Claude's prices.
    expect(costMicros("claude-opus-5", { ...NO_USAGE, inputTokens: 3000, outputTokens: 600 })).toBe(30_000);
  });

  it("prices an unknown model as expensive, never free", () => {
    const usage = { ...NO_USAGE, inputTokens: 1000 };
    expect(costMicros("gpt-something-new", usage)).toBeGreaterThan(costMicros("gpt-6.2-sol", usage));
  });

  it("splits OpenAI's input count into full-price, cached and cache-written tokens", () => {
    const u = usageOfResponse({
      usage: {
        input_tokens: 5000,
        input_tokens_details: { cached_tokens: 1200, cache_write_tokens: 800 },
        output_tokens: 900,
        output_tokens_details: { reasoning_tokens: 600 },
        total_tokens: 5900,
      },
    } as never);
    expect(u).toEqual({ inputTokens: 3000, outputTokens: 900, cacheReadTokens: 1200, cacheWriteTokens: 800 });
    expect(usageOfResponse({ usage: undefined } as never)).toEqual(NO_USAGE);
  });

  it("reads the SDK's usage, with its nulls as zero, and adds calls together", () => {
    const one = usageOf({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: 3,
      } as never,
    });
    expect(one).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 3 });
    expect(addUsage(one, one)).toEqual({ inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 6 });
    expect(usageOf({ usage: null })).toEqual(NO_USAGE);
  });
});
