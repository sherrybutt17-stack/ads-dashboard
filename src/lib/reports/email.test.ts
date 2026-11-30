import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EmailError, emailConfig, emailConfigured, senderProblem, sendEmail } from "./email";
import { renderReportEmail } from "./template";
import { adHocPeriod, type Period } from "./schedule";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.RESEND_API_KEY = "test-key";
  process.env.REPORT_FROM = "reports@growthguild.us";
  delete process.env.RESEND_API_URL;
  delete process.env.REPORT_REPLY_TO;
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.unstubAllGlobals();
});

const ok = (body: unknown = { id: "msg_1" }) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
  const spy = vi.fn(impl);
  vi.stubGlobal("fetch", spy);
  return spy;
}

const MSG = {
  to: ["owner@example.com"],
  subject: "s",
  html: "<p>h</p>",
  text: "t",
};

describe("configuration", () => {
  it("needs BOTH a key and a from address", () => {
    expect(emailConfigured()).toBe(true);
    delete process.env.REPORT_FROM;
    expect(emailConfigured()).toBe(false);
    process.env.REPORT_FROM = "reports@growthguild.us";
    delete process.env.RESEND_API_KEY;
    expect(emailConfigured()).toBe(false);
  });

  it("accepts RESEND_FROM when REPORT_FROM is not set", () => {
    // The name a deployment was actually configured with; it used to read as
    // "email not configured" despite a verified sender being present.
    delete process.env.REPORT_FROM;
    process.env.RESEND_FROM = "Growth Guild <noreply@send.example.com>";
    expect(emailConfig()?.from).toBe("Verispend <noreply@send.example.com>");
    delete process.env.RESEND_FROM;
  });

  it("prefers REPORT_FROM when both are set", () => {
    process.env.RESEND_FROM = "other@send.example.com";
    expect(emailConfig()?.from).toBe("Verispend <reports@growthguild.us>");
    delete process.env.RESEND_FROM;
  });

  it("🔴 sends under the product's name, whatever name the variable carries", () => {
    // The address is configuration; the name is the brand. A rename must not
    // wait for someone with access to the hosting settings.
    process.env.REPORT_FROM = "Growth Guild <noreply@send.example.com>";
    expect(emailConfig()?.from).toBe("Verispend <noreply@send.example.com>");
    process.env.REPORT_FROM = "noreply@send.example.com";
    expect(emailConfig()?.from).toBe("Verispend <noreply@send.example.com>");
    process.env.REPORT_FROM = "reports@growthguild.us";
  });

  it("honours a URL override", () => {
    process.env.RESEND_API_URL = "https://relay.internal/send";
    expect(emailConfig()?.url).toBe("https://relay.internal/send");
  });
});

describe("senderProblem", () => {
  it("accepts an address on your own domain", () => {
    expect(senderProblem("reports@growthguild.us")).toBeNull();
    expect(senderProblem("Growth Guild <reports@growthguild.us>")).toBeNull();
  });

  it("🔴 refuses a free-mail sender", () => {
    /*
     * Gmail and the rest publish DMARC p=reject, so mail claiming to be from
     * them is REJECTED, not merely filtered. Someone setting this up will reach
     * for their own gmail address first, and the failure would otherwise look
     * like the feature is broken.
     */
    for (const d of ["gmail.com", "yahoo.com", "outlook.com", "icloud.com"]) {
      expect(senderProblem(`me@${d}`)).toMatch(/p=reject/);
    }
  });

  it("refuses something that is not an address", () => {
    expect(senderProblem("not an address")).toMatch(/valid email/);
    expect(senderProblem("")).toMatch(/valid email/);
  });

  it("reads the address out of a display-name form", () => {
    expect(senderProblem("Reports <me@gmail.com>")).toMatch(/p=reject/);
  });
});

describe("sendEmail", () => {
  it("posts to the provider with a bearer token", async () => {
    const spy = stubFetch(async () => ok());
    await sendEmail(MSG);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("resend.com");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-key",
    );
  });

  it("returns the provider's message id", async () => {
    stubFetch(async () => ok({ id: "msg_42" }));
    expect(await sendEmail(MSG)).toEqual({ id: "msg_42" });
  });

  it("🔴 always includes a plain-text part", async () => {
    /*
     * HTML-only mail scores badly with every spam filter, and a client report
     * landing in junk is the failure this feature exists to avoid. It also
     * covers watches, screen readers and text-mode clients.
     */
    const spy = stubFetch(async () => ok());
    await sendEmail(MSG);
    const body = JSON.parse(String((spy.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.text).toBe("t");
    expect(body.html).toBe("<p>h</p>");
  });

  it("🔴 refuses a free-mail sender before calling the provider", async () => {
    process.env.REPORT_FROM = "me@gmail.com";
    const spy = stubFetch(async () => ok());
    await expect(sendEmail(MSG)).rejects.toThrow(/p=reject/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses when unconfigured, without calling anything", async () => {
    delete process.env.RESEND_API_KEY;
    const spy = stubFetch(async () => ok());
    await expect(sendEmail(MSG)).rejects.toThrow(/not configured/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses an empty recipient list", async () => {
    const spy = stubFetch(async () => ok());
    await expect(sendEmail({ ...MSG, to: [] })).rejects.toThrow(/No recipients/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("marks a bad key and an unverified domain as configurable", async () => {
    for (const status of [401, 403, 422]) {
      stubFetch(async () => ({
        ok: false,
        status,
        json: async () => ({ message: "nope" }),
      }) as unknown as Response);
      await sendEmail(MSG).catch((e: EmailError) => {
        expect(e.configurable, `status ${status}`).toBe(true);
      });
    }
    expect.assertions(3);
  });

  it("does not blame configuration for a provider outage", async () => {
    stubFetch(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ message: "down" }),
    }) as unknown as Response);
    await sendEmail(MSG).catch((e: EmailError) => {
      expect(e.configurable).toBe(false);
      expect(e.status).toBe(503);
    });
    expect.assertions(2);
  });

  it("survives a provider that answers with no JSON body", async () => {
    stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    }) as unknown as Response);
    expect(await sendEmail(MSG)).toEqual({ id: null });
  });
});

describe("sendEmail — the from/reply overrides and the agency account", () => {
  const body = (spy: ReturnType<typeof stubFetch>, i = 0) =>
    JSON.parse(String((spy.mock.calls[i] as [string, RequestInit])[1].body));

  it("puts an agency's name on our address without changing the address", async () => {
    const spy = stubFetch(async () => ok());
    await sendEmail({ ...MSG, from: "Salman Marketing via Growth Guild <reports@growthguild.us>" });
    expect(body(spy).from).toBe("Salman Marketing via Growth Guild <reports@growthguild.us>");
  });

  it("uses the reply address it is given, over the configured one", async () => {
    process.env.REPORT_REPLY_TO = "team@growthguild.us";
    const spy = stubFetch(async () => ok());
    await sendEmail(MSG);
    await sendEmail({ ...MSG, replyTo: "hello@salman.com" });
    expect(body(spy, 0).reply_to).toBe("team@growthguild.us");
    expect(body(spy, 1).reply_to).toBe("hello@salman.com");
  });

  it("still refuses a free-mail sender on our account, even as an override", async () => {
    const spy = stubFetch(async () => ok());
    await expect(sendEmail({ ...MSG, from: "Me <me@gmail.com>" })).rejects.toBeInstanceOf(EmailError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("🔴 sends an agency message with the agency key, to Resend itself", async () => {
    // The relay override is for our sender only. The agency team's domains
    // were verified through Resend, so its mail must go to Resend.
    process.env.RESEND_AGENCY_API_KEY = "agency-key";
    process.env.RESEND_API_URL = "http://127.0.0.1:9/emails";
    const spy = stubFetch(async () => ok({ id: "msg_agency" }));
    const res = await sendEmail(
      { ...MSG, from: "Salman Marketing <reports@salman.com>", replyTo: "hello@salman.com" },
      { account: "agency" },
    );
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer agency-key");
    expect(body(spy)).toMatchObject({ from: "Salman Marketing <reports@salman.com>", reply_to: "hello@salman.com" });
    expect(res).toEqual({ id: "msg_agency" });
  });

  it("refuses an agency send before any request when the agency key is missing", async () => {
    delete process.env.RESEND_AGENCY_API_KEY;
    const spy = stubFetch(async () => ok());
    const err = await sendEmail({ ...MSG, from: "a@b.com" }, { account: "agency" }).catch((e) => e);
    expect(err).toBeInstanceOf(EmailError);
    // Null: nothing left this process, so a fallback cannot double-send.
    expect(err.providerStatus).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("🔴 records the provider's status only when the provider answered", async () => {
    stubFetch(async () =>
      ({ ok: false, status: 403, json: async () => ({ message: "The salman.com domain is not verified." }) }) as unknown as Response,
    );
    const answered = await sendEmail(MSG).catch((e) => e);
    expect(answered.providerStatus).toBe(403);

    delete process.env.RESEND_API_KEY;
    const before = await sendEmail(MSG).catch((e) => e);
    expect(before.providerStatus).toBeNull();
  });

  it("keeps the provider's error name: a per-second limit and a used-up quota are both 429", async () => {
    stubFetch(async () =>
      ({
        ok: false,
        status: 429,
        json: async () => ({ name: "daily_quota_exceeded", message: "You have exceeded your daily email sending quota." }),
      }) as unknown as Response,
    );
    const quota = await sendEmail(MSG).catch((e) => e);
    expect(quota.providerStatus).toBe(429);
    expect(quota.providerCode).toBe("daily_quota_exceeded");

    stubFetch(async () => ({ ok: false, status: 502, json: async () => { throw new Error("not json"); } }) as unknown as Response);
    const unnamed = await sendEmail(MSG).catch((e) => e);
    expect(unnamed.providerCode).toBeNull();
  });
});

describe("renderReportEmail", () => {
  const period: Period = {
    startKey: "2026-07-01",
    endKey: "2026-07-31",
    key: "2026-07-31",
    label: "July 2026",
  };
  const base = {
    clientName: "Parfaire",
    period,
    url: "https://app.growthguild.us/r/abc",
    expiresAt: new Date("2026-09-01T00:00:00Z"),
    skipped: [],
  };

  it("names a board as a board, and leaves the report's wording alone", () => {
    const board = renderReportEmail({ ...base, document: "board" });
    expect(board.text).toContain("Your performance board for July 2026 is ready");
    expect(board.html).toContain(">View the board</a>");
    const report = renderReportEmail(base);
    expect(report.text).toContain("Your report for July 2026 is ready");
    expect(report.html).toContain(">View the report</a>");
    // The subject never changes with it: client and period only.
    expect(board.subject).toBe(report.subject);
  });

  describe("the ad-hoc personal message", () => {
    const withMsg = (message: string, senderName?: string) =>
      renderReportEmail({ ...base, message, senderName });

    it("🔴 never reaches the subject line", () => {
      /*
       * A subject is a header at the provider. A newline inside one is header
       * injection — the single most dangerous thing a caller-supplied string
       * could do here — so the subject is built from the client and the period
       * only, and this asserts it for a message that actively tries.
       */
      const nasty = "hello\nBcc: attacker@evil.com";
      const { subject } = withMsg(nasty);
      expect(subject).toBe("Parfaire — July 2026");
      expect(subject).not.toContain("Bcc");
      expect(subject).not.toContain("\n");
    });

    it("🔴 is HTML-escaped, never rendered as markup", () => {
      const { html } = withMsg('<script>alert(1)</script> & "quoted"');
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");
      expect(html).toContain("&amp;");
      expect(html).toContain("&quot;");
    });

    it("appears in both the html and the text part", () => {
      // Every message carries a plain-text alternative; a message that existed
      // only in the HTML would vanish for text-mode and screen-reader readers.
      const { html, text } = withMsg("Ahead of Thursday's call.");
      expect(text).toContain("Ahead of Thursday's call.");
      expect(html).toContain("Ahead of Thursday");
    });

    it("adds no figures of its own — the only figures are the ones the sender typed", () => {
      /*
       * Named for what it can actually check. The EMAIL can now contain a
       * figure — an operator may type "spend is $500" — so "the email has no
       * figures" is no longer true and a test claiming it would be lying. What
       * still holds is that the TEMPLATE generates none: strip the sender's
       * message out, and nothing quantitative is left.
       */
      const msg = "Spend was $1,234 and CPL fell 12%.";
      const { html, text } = withMsg(msg);
      expect(text).toContain(msg);
      const htmlWithout = html.replace("Spend was $1,234 and CPL fell 12%.", "");
      const textWithout = text.replace(msg, "");
      expect(htmlWithout).not.toMatch(/[$£€]\s?\d/);
      expect(textWithout).not.toMatch(/[$£€]\s?\d/);
      expect(textWithout).not.toMatch(/\d+(\.\d+)?%/);
    });

    it("🔴 strips CR/LF from the subject even when the client's display name carries them", () => {
      /*
       * `clientName` can be a display name the client edited, and it lands in
       * a header. A newline there is header injection at the provider.
       */
      const { subject } = renderReportEmail({
        ...base,
        clientName: "Parfaire\r\nBcc: attacker@evil.test",
      });
      expect(subject).not.toMatch(/[\r\n]/);
      expect(subject).toBe("Parfaire Bcc: attacker@evil.test — July 2026");
    });

    it("is omitted entirely when blank or whitespace", () => {
      for (const m of ["", "   ", "\n"]) {
        const { html } = withMsg(m);
        // No empty bubble: an operator who typed nothing gets the same email
        // the scheduled path sends.
        expect(html).not.toContain("white-space:pre-line");
      }
    });

    it("names the sender when one is given, and does not invent one", () => {
      expect(withMsg("hi", "Sherry").text).toContain("Sherry shared your report");
      expect(renderReportEmail(base).text).toContain("Your report for July 2026 is ready");
    });
  });

  it("names the client and the period in the subject", () => {
    expect(renderReportEmail(base).subject).toBe("Parfaire — July 2026");
  });

  it("🔴 carries no figures at all", () => {
    /*
     * Meta restates for up to 28 days, so a monthly report emailed on the 1st
     * is provisional for most of its life. A number in an email is frozen
     * forever and cannot be corrected; the same number behind the link is
     * resolved when the link is opened.
     */
    const { html, text } = renderReportEmail(base);
    // No currency, no percentages — the only digits are dates.
    expect(html).not.toMatch(/[$£€]\s?\d/);
    expect(text).not.toMatch(/[$£€]\s?\d/);
    expect(text).not.toMatch(/\d+(\.\d+)?%/);
  });

  it("includes the link and its expiry", () => {
    const { html, text } = renderReportEmail(base);
    expect(html).toContain("https://app.growthguild.us/r/abc");
    expect(text).toContain("https://app.growthguild.us/r/abc");
    expect(text).toContain("1 September 2026");
  });

  it("🔴 escapes a client name that contains markup", () => {
    const { html } = renderReportEmail({
      ...base,
      clientName: '<script>alert(1)</script>',
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes the URL too", () => {
    const { html } = renderReportEmail({ ...base, url: 'https://x/"onmouseover=' });
    expect(html).not.toContain('"onmouseover=');
  });

  it("🔴 names a gap rather than hiding it", () => {
    const skipped: Period[] = [
      { startKey: "2026-05-01", endKey: "2026-05-31", key: "2026-05-31", label: "May 2026" },
      { startKey: "2026-06-01", endKey: "2026-06-30", key: "2026-06-30", label: "June 2026" },
    ];
    const { text } = renderReportEmail({ ...base, skipped });
    expect(text).toContain("May 2026");
    expect(text).toContain("June 2026");
    expect(text).toContain("2 earlier periods");
  });

  it("phrases a single missed period in the singular", () => {
    const skipped: Period[] = [
      { startKey: "2026-06-01", endKey: "2026-06-30", key: "2026-06-30", label: "June 2026" },
    ];
    const { text } = renderReportEmail({ ...base, skipped });
    expect(text).toContain("No report went out for June 2026");
    expect(text).not.toContain("earlier periods");
  });

  it("says nothing about gaps when there are none", () => {
    expect(renderReportEmail(base).text).not.toContain("No report went out");
  });

  it("uses tables and inline styles, not modern CSS", () => {
    // Outlook ignores flexbox and grid, and strips <style> blocks.
    const { html } = renderReportEmail(base);
    expect(html).toContain("<table");
    expect(html).not.toContain("display:flex");
    expect(html).not.toContain("display:grid");
    expect(html).not.toContain("<style");
  });
});

describe("adHocPeriod", () => {
  it("labels a hand-picked range the way every other range is labelled", () => {
    // Not two raw ISO dates in a client's subject line.
    const p = adHocPeriod("2026-08-20", "2026-09-18");
    expect(p.label).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(p.label).toMatch(/Aug/);
    expect(p.label).toMatch(/Sep/);
    expect(p).toMatchObject({ startKey: "2026-08-20", endKey: "2026-09-18", key: "2026-09-18" });
  });
});
