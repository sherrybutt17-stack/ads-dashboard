# Setup

Everything here gates the data pipes and cannot be automated from inside the
app. Work top to bottom.

> **Do step 4 first if you are short on time.** GoHighLevel has no
> stage-transition history API — every day the webhook is not live is a day of
> pipeline history that cannot be recovered later by any means. Meta history
> backfills fine; GHL history does not.

---

## 0 · Local install

```bash
npm install
cp .env.example .env.local     # fill in as you work through the steps below
npm run db:push                # create the tables
npm run dev
```

Generate the two secrets:

```bash
openssl rand -hex 32           # ENCRYPTION_KEY
openssl rand -hex 32           # CRON_SECRET
```

---

## 1 · Database — Neon or Supabase

Both free tiers are ample here; this data is small. The driver is selected
automatically from the connection string, so switching later is only an env var
change.

### Option A — Neon (recommended)

1. Create a project at <https://console.neon.tech>.
2. Copy the **pooled** connection string.
3. Set `DATABASE_URL`. It must end in `?sslmode=require`.

### Option B — Supabase

1. Create a project at <https://supabase.com/dashboard>.
2. **Project Settings → Database → Connection string → Transaction pooler.**
   Use the **pooler** URL (port **6543**), not the direct one (5432) — serverless
   functions open a connection per invocation and will exhaust the direct
   connection limit under webhook load.
3. Replace `[YOUR-PASSWORD]` with your database password.

> ⚠️ **Supabase free pauses a project after a period of inactivity, and an
> actually-paused project needs a manual unpause.** For most apps that is
> harmless. Here it is the one failure mode that loses data permanently: if the
> database is unreachable when GoHighLevel fires a webhook, that stage
> transition is gone — there is no history API to re-fetch it from.
>
> In practice the hourly cron keeps the project active. If you use Supabase,
> confirm the cron is actually running before relying on it, and check the
> "Meta data freshness" health row periodically.

Then, either way:

```bash
npm run db:push
```

### 1b · Upgrading a database that already has data

`db:push` is correct for a **fresh** database and only for a fresh one. It
diffs `schema.ts` against the database and writes its own DDL, which makes it
very good at adding columns and completely incapable of the one thing an
existing deployment needs: **moving data**. A `NOT NULL` column added to a table
that already holds rows has no value to put in them, so push either prompts or
fails.

These migrations therefore run **by hand, in this order, before `db:push`**:

```bash
psql "$DATABASE_URL" -f drizzle/0022_loose_lady_ursula.sql
psql "$DATABASE_URL" -f drizzle/0023_tenancy.sql       # agencies + agency_id
psql "$DATABASE_URL" -f drizzle/0024_audit_agency.sql  # audit_log.agency_id
npm run db:push                                        # everything else
```

Why the order is load-bearing, not a preference:

- **0023 before push.** `clients.agency_id` and `users.agency_id` are `NOT NULL`
  on populated tables. 0023 adds them nullable, backfills every existing row to
  the bootstrap agency, then tightens. Afterwards push sees a matching schema
  and leaves those tables alone.
- **0024 after 0023.** It reads `clients.agency_id`, which 0023 creates.
- **Both before push**, not instead of it — push still applies everything else.

Two later migrations sit outside that ordering, because neither adds a `NOT
NULL` column to a populated table — which is exactly what `db:push` handles
well. Push applies both; the files exist for anyone applying migrations in
sequence:

- **`0025_tiktok_reconcile.sql`** — `clients.last_tiktok_reconciled_at`. NULL is
  the correct starting value: it reads as "never reconciled", so every existing
  client is picked up by the next nightly run rather than appearing already
  trued up.
- **`0026_ad_budgets.sql`** — the `ad_budgets` table behind budget pacing (§5e).
  A new table with no backfill; until a budget is entered, the pacing panel
  reports "no budget set" and still projects where the month lands.
- **`0027_pacing_alerts.sql`** — `clients.last_pacing_alert_at` and
  `.last_pacing_alert_status`, the suppression state for pacing alerts (§5e).
  Both NULL means "never alerted", which correctly reads as nothing to
  suppress.
- **`0028_connect_stash.sql`** — the `connect_stash` table, which holds the
  credential between "they signed in" and "these accounts are theirs" for both
  self-serve connect flows. 🔴 **Apply this BEFORE deploying the code that
  reads it.** Deployed the other way round, both *Continue with Facebook* and
  Google's client sign-in fail on a missing table — a 500 where the old code
  merely said "expired". It replaces a per-provider in-process `Map` that could
  never work on Vercel: the OAuth callback and the account picker are different
  serverless functions, so the Map written by one was never the Map read by the
  other, and both flows reported "that sign-in has expired" on every attempt.
- **`0031_agency_email_domains.sql`** — the `agency_email_domains` table behind
  **Settings → Email domain**, where an agency verifies its own domain so its
  invites, password resets and reports go out from it. Apply before deploying
  the code that adds domains: sending degrades on its own (a missing table reads
  as "no domain", so mail keeps going from `REPORT_FROM` under the agency's
  name), but adding a domain fails until the table exists. Needs
  `RESEND_AGENCY_API_KEY` — a **Full access** Resend key — in the environment;
  without it the tab says custom domains aren't available.
- **`0036_support_tickets.sql`** — the `support_tickets` and `support_messages`
  tables behind an agency's **Support** page and the platform team's **Support
  inbox**. Ticket numbers start at #1001. 🔴 **Apply this BEFORE deploying the
  code that reads it** — both pages read these tables on load.
- **`0037_platform_roles_two_step.sql`** — platform team roles
  (`users.platform_role`, `platform_member_agencies`) and emailed sign-in codes
  (`login_challenges`, `users.two_step_at`). 🔴 **Apply this BEFORE deploying
  the code that reads it**: every signed-in request reads `users.platform_role`,
  and every sign-in writes `login_challenges`. No existing login gets a role,
  and no role stored means Superadmin (§3), so nobody loses access. Run the file
  itself, not only `db:push`: it also adds `users_platform_role_check`, which
  makes the database refuse any role outside the list. If `db:push` ever offers
  to drop that constraint, say no. 🔴 **To undo it, follow the steps in the
  file's header, in order.** The previous code treats every team login as a
  full Superadmin, so restricted members have to be disabled before it goes
  back.
- **`0038_verispend_billing.sql`** — the `agency_billing` and `stripe_events`
  tables behind self-serve plans (§5f). 🔴 **Apply this BEFORE deploying the
  code that reads it**: sign-up writes `agency_billing` inside its
  transaction, so without the table every sign-up fails with a 500. Purely
  additive, and no existing agency gets a row, so the agencies that were
  there before never see a plan step, a Billing page or a client limit. Apply
  0036 and 0037 first. To undo: deploy the previous code, then
  `DROP TABLE IF EXISTS stripe_events, agency_billing;`.
- **`0039_ai_ask.sql`** — the `ai_usage` table (one row per AI request and
  what it cost) and the `ask_answers` table behind **Ask about [client]**.
  🔴 **Apply this BEFORE deploying the code that reads it.** Without it Ask
  answers "not available" and written summaries are drafted as before with
  their cost unrecorded; nothing else breaks. Purely additive: no agency or
  client gets a row. Ask itself is a pilot on Growth Guild's own clients only
  (`src/lib/ai/access.ts`), and needs `OPENAI_API_KEY` set in Vercel (§5g). To
  undo: deploy the previous code, then `DROP TABLE IF EXISTS ask_answers, ai_usage;`.

0036, 0037, 0038 and 0039 are safe to re-run, and each is tested against a real
Postgres (`src/db/support-tickets-migration.test.ts`,
`src/db/platform-roles-migration.test.ts` — the second also runs over an
earlier draft of 0037 — `src/db/verispend-billing-migration.test.ts` and
`src/db/ai-ask-migration.test.ts`).

The ordered three are guarded and safe to re-run, deliberately with no wrapping
transaction: a half-applied migration you can simply run again is worth more
than an all-or-nothing one that leaves you working out which half landed. Each
is covered by a test that runs the real file against a real Postgres
(`src/db/tenancy.test.ts`, `src/db/audit-agency.test.ts`).

> ⚠️ **Back up first.** `stage_transitions` is the one table in this database
> that cannot be rebuilt from any upstream API — see the note at the top of this
> file. Take a snapshot before running any of this.

---

## 2 · Meta Marketing API

You need an app and a **System User** token. System user tokens never expire,
which is what an unattended sync job requires — a normal user token dies after
60 days, or sooner if that person changes their password.

1. **Create an app** at <https://developers.facebook.com/apps> → type
   **Business**. Note the App ID and App Secret → `META_APP_ID`,
   `META_APP_SECRET`.
2. **Business Settings → Users → System Users → Add.** Give it Admin.
3. **Assign assets:** add the ad account(s), with at least *Analyst* access.
4. **Generate a token** for the system user. Select your app and request
   **`ads_read` only**.
   - Do **not** request `ads_management` — that is write access and attracts
     heavier review for no benefit here.
   - Do **not** tick "expires in 60 days".
5. Set `META_SYSTEM_USER_TOKEN`.
6. Leave `META_API_VERSION=v25.0`.

**App Review:** not needed while the token holder has a role on the app and
access to the ad account (Standard Access). You only need review + Business
Verification to serve ad accounts you do not manage.

**If a client's ad account is in a different Business Manager**, you cannot
reach it with your system user token. Enter a per-client token override in the
setup wizard (step 3) instead.

### 🔴 If the app uses "Facebook Login for Business"

Check the app's **Use cases** in the Meta dashboard. If it says *Facebook Login
for Business* rather than plain *Facebook Login*, the two products take
different — mutually exclusive — dialog parameters:

| Product | Dialog parameter |
|---|---|
| Facebook Login | `scope=ads_read` |
| **Facebook Login for Business** | `config_id=<configuration id>`, and **no** `scope` |

Set **`META_LOGIN_CONFIG_ID`** and the app sends the right one. Unset, it sends
`scope`, which is correct for the classic product.

To get the id: app dashboard → **Use cases → Facebook Login for Business →
Customise → Configurations → Create configuration**, choose **`ads_read`** as
the permission, save, and copy the configuration ID.

> ⚠️ **The failure is actively misleading.** Invoking the Login-for-Business
> dialog with `scope` reports *"Can't load URL: The domain of this URL isn't
> included in the app's domains"* — pointing at a field that is already
> correct. Expect to re-enter, re-save and re-verify App Domains several times
> before doubting the message. Check the use case FIRST.

### "Continue with Facebook" — extra app settings

The wizard's **Continue with Facebook** button (step 3) sends the browser to
Meta's OAuth dialog. That dialog refuses to render unless the app itself is
told which domain is allowed to receive the callback — the failure is a Meta
page reading *"Can't load URL: The domain of this URL isn't included in the
app's domains."* Nothing in this repo can cause or fix it; it is app config.

In <https://developers.facebook.com/apps> → your app:

1. **App settings → Basic**
   - **App Domains:** `dash.growthguild.us` (host only, no scheme, no path)
   - **+ Add Platform → Website → Site URL:** `https://dash.growthguild.us/`
   - Save changes.
2. **Products → + Add Product → Facebook Login → Settings**
   - **Client OAuth Login:** Yes
   - **Web OAuth Login:** Yes
   - **Valid OAuth Redirect URIs** — exactly, one per line:
     - `https://dash.growthguild.us/api/oauth/meta/callback`
     - `http://localhost:3000/api/oauth/meta/callback` (for local dev)
   - Save changes.

The redirect URI the app sends is always `{base}/api/oauth/meta/callback`,
where `{base}` is `NEXT_PUBLIC_APP_URL` if set, otherwise the Vercel production
domain (see `src/lib/app-url.ts`). 🔴 So a `NEXT_PUBLIC_APP_URL` left at
`http://localhost:3000` in Vercel's env produces this same Meta error on the
deployed site, with the app settings perfectly correct. Check that variable
first.

**While the app is in Development mode**, only Facebook users holding a role on
it (admin / developer / tester) can complete the flow — everyone else gets an
error even with the domains set. `ads_read` for arbitrary users needs App
Review; see above.

> ⚠️ **Pin the API version.** Expired Marketing API versions do **not** error —
> Meta silently falls back to an older one, changing behaviour with no signal.
> Versions last roughly 12 months. Review this twice a year.

---

## 2b · Google Ads API — optional

Skip this entirely if no client runs Google Ads; the dashboard works Meta-only,
and the wizard's Google step stays inert until these are set.

There are **two ways** a Google Ads account can reach this dashboard, and the app
supports both:

| | **Model A — agency MCC** | **Model B — client signs in** |
|---|---|---|
| How | client links their account to your Manager account | client clicks *Continue with Google*, authorizes with their own Google login |
| Credential | one agency refresh token, in env | a per-account token, encrypted in the database |
| `login-customer-id` | your MCC | **theirs**, discovered automatically |
| Needs OAuth verification | no | **yes** |

Model B is the front door — nobody has to be talked through a link request — and
Model A stays as the fallback. The app resolves `login-customer-id` per account,
so the two coexist without interfering.

### 🔴 Changed 2026-09-09: no developer token, no API Center

Google **sunset developer tokens on 9 September 2026**. API access now belongs to
the **Google Cloud project that owns your OAuth client**, and you apply for it on
that project's **Google Ads API** page in Cloud Console — not in a manager
account's API Center, whose applications "won't be processed". A token sent in
the `developer-token` header is "optional and ignored". **You no longer need a
Google Ads manager account** unless you use Model A.

| Level | Real accounts? | Daily operations | How you get it |
|---|---|---|---|
| Test | no | 15,000 (test only) | on enabling the API |
| **Explorer** | **yes** | **2,880** | *Upgrade access level* → apply; automated |
| **Basic** | yes | 15,000 | apply again once branding is published; automated, minutes |
| Standard | yes | unlimited | manual review; not needed here |

A `Search`/`SearchStream` request counts as **one** operation however many rows
it returns, and a sync makes exactly one per account — so Explorer alone covers
~2,880 account-syncs a day. The practical ceiling is the dashboard-load refresh
(up to 96 calls a day for one account whose dashboard sits open all day): ~30
accounts on Explorer, ~156 on Basic. Apply for Basic anyway — it is free and
automatic once branding is published.

Two known Google issues (Sept 2026): Basic/Explorer applications are rejected
for projects on the **Cloud Free Trial** or with **suspended billing** — use a
paid billing account (the API itself is free) — and projects that used a Test
developer token *before* 9 Sept may see `AUTHORIZATION_ERROR` after upgrading. A
fresh project avoids the second.

### The steps (Model B)

Do them in this order — several pages refuse values until an earlier step is
done. Use one company Google account throughout, with 2-step verification on.

1. **Cloud project:** at <https://console.cloud.google.com> create a project and
   make sure it is on a **paid** billing account, not the Free Trial.
2. **Enable the Google Ads API** (APIs & Services → Library).
3. **Google Auth Platform → Get started:** app name **Growth Guild**, support
   email, audience **External**, developer contact email (Google's review mail
   goes here — add a second, shared address so it is never missed).
4. **Branding:** add the authorized domain **`growthguild.us` first** — the URL
   fields reject anything whose domain is not listed — then home page
   `https://dash.growthguild.us/about`, privacy `…/legal/privacy`, terms
   `…/legal/terms`. All three must load logged out (they are carved out of the
   auth gate in `src/proxy.ts`). Logo optional: square, 120×120, ≤1 MB.
5. **Domain ownership:** `growthguild.us` verified in **Search Console** as a
   Domain property (DNS TXT record) by an account that is Owner or Editor on the
   Cloud project. **Leave that TXT record in DNS permanently** — removing it
   withdraws the verification.
6. **Clients → Create client:** type **Web application**, one redirect URI,
   exactly `https://dash.growthguild.us/api/oauth/google/callback`. No
   JavaScript origins and **no `localhost`** — the reviewer checks every client
   in the project, so keep dev clients in a separate project.
   → `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`.
7. **Data Access:** add `https://www.googleapis.com/auth/adwords` (manually) and
   confirm it is listed under **sensitive** scopes. Nothing else.
8. **Audience → Publish app** (status *In production*). Never stay in
   *Testing*: Google **revokes refresh tokens after 7 days** there, so every
   client connection silently dies within a week.
9. **Branding → Verify branding** (automated, minutes) → **Publish branding**
   within 7 days, or it has to be verified again.
10. **Google Ads API page** (`console.cloud.google.com/google/ads-apis/overview`):
    accept the terms, then *Upgrade access level* → **Explorer**, then **Basic**.
11. **Vercel env:** `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, and
    `NEXT_PUBLIC_APP_URL=https://dash.growthguild.us` (the redirect URI is built
    from it). Leave `GOOGLE_ADS_API_VERSION` unset — the code pins a supported
    version. Delete any old `GOOGLE_ADS_DEVELOPER_TOKEN`; it is ignored.
12. **Submit OAuth verification** (Verification Center) — justification text,
    demo-video shot list and pre-submission checklist are in
    **`GOOGLE-VERIFICATION.md`**. Allow 3–10 business days.

*Published but unverified* is usable meanwhile: clients see "Google hasn't
verified this app" (*Advanced → Go to Growth Guild* continues) and the app is
capped at **100 users for its lifetime, not resettable**. If verification is
**rejected**, Google cuts off the scope for everyone until it is fixed and
resubmitted — fix what the reviewer will check before submitting.

> **No CASA.** The annual third-party security assessment applies to
> *restricted* scopes. `adwords` is *sensitive*, so this is standard review.
> The app requests `adwords` and nothing else — deliberately, since one extra
> scope changes which review you are in.

### Tell clients before they connect

- Google requires **2-step verification** on the account that signs in, and may
  require a **passkey**; a brand-new passkey can take **7 days** to be trusted.
  Ask clients to set one up (g.co/passkeys) before onboarding day.
- A client on a **Google Workspace** account may need their admin to mark the
  app as trusted before the sign-in is allowed.
- Google allows **100 refresh tokens per Google account per OAuth client**; the
  oldest is silently invalidated past that. One staff member connecting a very
  large number of clients from their own login will hit it — have clients sign
  in themselves.

### For Model A only (agency MCC)

13. **Refresh token:** authorize once as the MCC-owner user with scope
    `https://www.googleapis.com/auth/adwords` and offline access (the OAuth
    Playground is the quickest path) → `GOOGLE_ADS_REFRESH_TOKEN`. Google
    refresh tokens are reusable and do not rotate.
14. Set `GOOGLE_ADS_LOGIN_CUSTOMER_ID` to the **MCC id, digits only** (no
    dashes). Accounts connected through Model B store their own manager id and
    ignore this.
15. **Link each client account to the MCC**, then paste that account's Customer
    ID into the wizard. It is verified against the API immediately, echoing back
    the account name so a wrong id is caught in the moment.

### Domain strategy — this constrains white-label

Google's *Authorized domain* covers every subdomain of the top private domain,
so `<client>.growthguild.us` is free on the OAuth side and Vercel wildcards
scale it. **Client-owned vanity domains do not scale** — each is a separate top
private domain needing its own Authorized Domain entry and its own Search
Console verification. Adding a redirect URI, or changing the app name, logo or
policy links, triggers re-verification.

**Rule: run OAuth only on the agency's own domain.** Client vanity domains may
serve read-only report views; never the consent flow.

> ⚠️ **API version.** The code pins `v25` (released July 2026, supported until
> August 2027); minor releases are served on the same `/v25` endpoint. Google
> **hard-errors** on a sunset version — v22, the previous default, stops
> answering on 7 October 2026 — which is the better failure than Meta's silent
> fallback. Re-check <https://developers.google.com/google-ads/api/docs/sunset-dates>
> before mid-2027; `GOOGLE_ADS_API_VERSION` overrides the pin without a code
> change. A separate nightly cron (`/api/cron/google-sync`) reconciles Google
> spend; it never touches the Meta pipeline.

---

## 3 · Deploy

Webhooks need a public HTTPS URL, so the GHL step cannot be completed against
localhost.

1. Push to GitHub, import into Vercel.
2. Set every variable from `.env.example` in Vercel's project settings.
3. Set `NEXT_PUBLIC_APP_URL` to the deployed origin. It renders the per-client
   webhook URL, every link that goes out by email, and each provider's OAuth
   `redirect_uri`. On Vercel the deployment's own domain is used as a fallback,
   so an omission is no longer silently `localhost` — but a custom domain in
   front of the project is invisible to that fallback, so set it explicitly.
4. Set `DASHBOARD_PASSWORD`. **Without it the dashboard is publicly readable.**
   To use it, sign in with the **email field left blank** and this password.
   It is accepted only until somebody has a working login of their own, or when
   it is bound to a named one with `DASHBOARD_BOOTSTRAP_EMAIL`. The login page
   deliberately does not mention it: that page is public, and it is where
   Google's OAuth reviewer lands.

### First logins — invite yourself first

Nobody types a password for anyone else. **Users → Invite someone** (for the
platform team, **Team & roles → Invite team member**) makes the login and
produces a one-time link; the person opens it and chooses their own password.
The link is emailed when email works (§5d), and is always shown on
screen with a **Copy link** button, so invites work before the sending domain
is verified — paste it into WhatsApp or Slack yourself.

1. Sign in with the shared password (blank email).
2. Open **Team & roles** → **Invite team member**, invite **yourself** as
   **Superadmin**, copy the link.
3. Open the link, choose your password, then sign in with your email and the
   code emailed to you (see *Sign-in codes* below).
   **From this moment the shared password stops working.** It closes the
   first time someone on the team — anyone on the platform team, or an Agency
   login of this agency — has set up their own login. Sending an invite does
   not close it, and neither does a client setting up theirs, so a lost link or
   a client who is quicker than you never locks you out.
4. Invite the rest of the platform team the same way. Then invite each client
   from **Users** as **Client**, ticking the dashboards they may see.

| Role | Sees |
|---|---|
| Client | Only the dashboards ticked for them. No setup. |
| Agency | The whole agency: every client, setup, connections, client logins. |
| Platform team | Every agency, as far as their team role allows (below). |

Invite links work once and expire after **7 days**; **New invite link** on a
waiting login replaces it and kills the old one. For someone already set up,
**Send password link** sends a 24-hour link to choose a new password; their
current password keeps working until they use it. Nobody can disable or remove
their own login, and an Agency login cannot manage a Superadmin.

### Sign-in codes

Every personal login has a second step now: after the password, a 6-digit
code is emailed to the login's own address. A code works once and expires
after 10 minutes.

- 🔴 **Set up email before you deploy this.** Codes go out through the same
  email account as invites and reports: `RESEND_API_KEY` and `REPORT_FROM`
  (§5d).
- **If the code email can't be sent because email is broken** (email isn't set
  up, the provider refuses the key or sender, the provider is down, or the
  request fails or times out), the person is signed in with their password
  only, so an email problem never locks anyone out. That sign-in lasts **12
  hours**, not 30 days, so the next one passes a code once email works again.
  The audit log records each one: an `auth.login` row with `twoStep: false` and
  `twoStepSkipped` set to `email_not_configured` or `email_failed`. If you see
  these, fix email. Until you do, a password alone is enough to get in.
- **If the provider is only busy** (it answers "too many requests" twice: its
  per-second limit, not a used-up quota), the
  person is asked to try again in a minute and is **not** signed in — a burst
  of mail can be caused on purpose, so it must never stand in for the code.
  Recorded as `auth.code_failed` with reason `email_busy`.
- **If the email account's daily or monthly sending quota is used up**, the
  person is told codes can't be emailed right now and is **not** signed in
  either — sign-ups and password resets can burn a quota on purpose. Recorded
  as `auth.code_failed` with reason `email_quota`. Until the quota resets
  (midnight UTC for a daily one), only the shared password gets in, so check
  that the Resend plan behind `RESEND_API_KEY` has room for every report,
  invite and sign-in code.
- **The shared password doesn't use a code.** It signs in as the account named
  in `DASHBOARD_BOOTSTRAP_EMAIL`, or as nobody on a first run (see above).
- **Team & roles** shows which team logins have used a code at least once
  (the *Two-step* column).

Limits, per login, so nobody can flood the email account or guess a code:

- **At most 5 code emails in 15 minutes, and 20 a day.** Over that, the page
  asks for the newest code already sent, or says how many minutes to wait.
  A sign-in whose code couldn't be sent because email is broken or the quota
  is used up doesn't count.
- **At most 20 wrong codes a day.** After that the login can't get in until the
  next day, or until the person resets their password with **Forgot your
  password?** — a new password clears the count.
- **Send a new code** works every 30 seconds, and only within 30 minutes of
  typing the password. A code sent before a password change stops working.
- In the audit log: `auth.code_sent`, `auth.code_resent`, `auth.code_wrong`,
  `auth.code_limited` (reason `too_many_codes` or `too_many_wrong`) and
  `auth.code_failed` (reason `email_failed`, `email_not_configured`, `email_busy`
  or `email_quota`).

### Platform team roles

Platform team logins are invited and managed on **Team & roles**. Each one has
a role:

| Role | Can do |
|---|---|
| Superadmin | Everything, including adding, changing and removing other superadmins and admins. |
| Admin | Everything except managing superadmins or other admins. |
| Support lead | Works in every agency: fixes connections, answers and assigns tickets, reads the audit log. |
| Onboarding specialist | Sets up new agencies: connects accounts and maps pipelines, in assigned agencies only. |
| Support agent | Answers tickets and looks into problems in assigned agencies. Can't change settings. |
| Engineer (read-only) | Sees everything to debug problems. Can't change anything or reply to tickets. |

- 🔴 **No role stored means Superadmin.** Every team login that existed before
  roles keeps everything it could do. A stored role the code doesn't know gives
  nothing (that login can't sign in), and the database refuses one anyway.
- A superadmin can give any role. An admin can give only the roles below admin.
- Only superadmins and admins can run the platform team's own agency: its
  **Users**, its **Settings** and email domain, and adding clients to it.

### Cron — the nightly reconcile

Both platforms restate spend and conversions for up to ~28 days as attribution
windows fill, so each night re-pulls that whole trailing window and upserts.
That is what keeps an arbitrary date range matching Ads Manager instead of
drifting.

Clients are **not** all in one timezone, and both Meta and Google bucket days in
the ad account's timezone, so each client's day closes at a different instant.
The endpoints therefore gate each client on:

> *has this client's local reconcile hour (default **03:00**) passed without a
> reconcile since?*

— rather than "is it exactly 3am for them right now". This matters more than it
looks:

- It is **safe at any cadence**, so a best-effort free scheduler is fine.
- A **late or skipped run costs nothing but latency** — the client is still
  overdue and gets picked up next time. An exact-hour match would silently drop
  every client at that offset for the night.
- It is **idempotent**, so multiple triggers can coexist without double work.

Hour 3 rather than 2 because local 2am does not exist on spring-forward day in
the US, EU or Australia.

**Two triggers, deliberately:**

| Trigger | Cadence | Role |
|---|---|---|
| `.github/workflows/reconcile.yml` | every 3 hours | Primary. Each client reconciled within 3h of its local 3am. Calls all three platform crons. |
| `.github/workflows/reports.yml` | hourly | Scheduled report email (§5d). No-op until `RESEND_API_KEY` is set. |
| `vercel.json` crons | once daily | Backstop for **Meta and Google only**. |

Whichever fires first does the work; the other finds nothing to do.

> ⚠️ **TikTok has no backstop.** Vercel's Hobby tier allows two cron jobs and
> Meta and Google hold both, so `/api/cron/tiktok-sync` runs from the GitHub
> workflow and nowhere else. If that workflow is disabled, TikTok stops being
> reconciled while the other two degrade only to daily — and the symptom is
> subtle, because the on-load refresh keeps *today* current, so a TikTok tab goes
> on looking live while every day behind it quietly freezes. Moving to Vercel Pro
> (or adding a third free trigger) removes the asymmetry.

The GitHub trigger needs a `CRON_SECRET` repo secret under
*Settings → Secrets and variables → Actions*, matching the value in Vercel's
environment variables.

> If you ever rotate or remove that secret, comment the two `schedule` lines in
> the workflow back out at the same time. Otherwise every run fails on the guard
> step — correct behaviour, but it emails a failure every 3 hours, and recurring
> red trains people to ignore the one failure that matters. Nothing is missed
> while it is off; the daily Vercel cron still reconciles.

> ⚠️ GitHub disables scheduled workflows after **60 days of no repo activity**
> (it emails you first). The daily Vercel cron is the safety net if that happens.

**Manual true-up**, ignoring the overdue gate entirely:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
  "https://<your-app>.vercel.app/api/cron/meta-sync?force=1"
```

`?hour=N` overrides the local reconcile hour. The response reports `targetHour`,
how many abandoned `sync_runs` rows were cleared (`reaped`), and per-client
`synced` / `skipped` / `deferred` / `failed`.

**`deferred` is the one to watch.** A run stops dispatching new clients at 240s
to leave headroom to respond, and reports the rest as deferred rather than being
killed mid-loop with no record. One-off deferrals are harmless — the next run
picks them up. Persistent ones mean the client count has outgrown a single
invocation, and the reconcile should move to a queue or a Pro plan.

---

## 4 · GoHighLevel — build the marketplace app ONCE

This is a one-time setup. After it, adding a client is a single click: they
install the app and stage changes start streaming. No workflow building, ever.

> **Why an app and not a Private Integration Token?** Webhook subscriptions
> attach to a marketplace app. A PIT has no webhook capability at all, which is
> why the token route requires hand-building a workflow in every sub-account.
> And workflows **cannot** be created via API — GHL's entire workflows product
> is a single read-only `GET /workflows/` endpoint, with no `workflows.write`
> scope in existence. Requests for workflow CRUD have been open since 2022.

### 4a · Create the app

<https://marketplace.gohighlevel.com> → **My Apps → Create App**

- Distribution: **Agency & Sub-Account**
- Keep it **private/unlisted** — it does not need to be publicly listed.
- Redirect URI: `https://YOUR-DOMAIN/api/oauth/callback`

Copy the **Client ID** and **Client Secret** → `GHL_CLIENT_ID`,
`GHL_CLIENT_SECRET`.

### 4b · Scopes — ⚠️ these lock permanently

Select exactly:

- `opportunities.readonly`
- `contacts.readonly`
- `locations.readonly`

> **Scopes can only be edited while the app is in draft.** Once it goes live
> they are frozen, and changing them means publishing a new app version and
> having every client reinstall. Err toward including a scope you *might* need.
> (The webhook URL and event list stay editable forever — only scopes freeze.)

### 4c · Subscribe to webhook events

App → **Advanced Settings → Webhooks**. Set the URL to:

```
https://YOUR-DOMAIN/api/webhooks/crm
```

Note: **no token in the path.** This is the app-level receiver — one URL for
every client, with tenants told apart by `locationId` in the payload.

Enable these events:

| Event | Why |
|---|---|
| `OpportunityCreate` | New leads entering the pipeline |
| `OpportunityStageUpdate` | **The important one** — every stage movement |
| `OpportunityStatusUpdate` | won / lost / abandoned |
| `ContactCreate` | Contact records + attribution |
| `INSTALL` / `UNINSTALL` | Tracks app installs and removals |

### 4d · Add a client

In the dashboard: **Add client** → **Install on a sub-account**. You'll be sent
to GHL to choose the sub-account and returned automatically. Pipeline stages
import on the way back, so you land straight on the mapping screen.

Then map stages, connect the ad account, and you're done. The client's timezone
is adopted from the Meta ad account automatically.

> **Stages import unmapped, deliberately.** The wizard offers a name-based
> suggestion for each one and a button to apply them all, but nothing is written
> to the mapping until you save. Nothing downstream can tell a guess from a
> confirmed mapping — there is no column for it — so a guess written at import
> would be counted by the funnel and would turn the "stage mapping complete"
> health check green without anyone having looked. Check the suggestions before
> accepting them; `Disqualified` in particular must not be mapped to `Lost`
> (see the stage list in `src/lib/stages.ts` for why).

### Fallback: Private Integration Token

Still supported for sub-accounts where the app cannot be installed. Leave
`GHL_CLIENT_ID` unset and the wizard falls back to token entry plus the
per-client webhook URL, which then does require hand-building a workflow
(Automation → Workflows → trigger **Pipeline Stage Changed** → action
**Webhook** → **publish it**; a draft workflow fires nothing).

### 4e · Sharing a sub-account between clients

Some sub-accounts hold more than one business's leads. The client the app is
installed on (the **holder**) can feed up to four other clients of the same
agency. Each lead then counts on ONE dashboard, chosen by GoHighLevel tags.

- **Who:** the agency decides. Its own logins (and Growth Guild) add a client,
  stop sharing and choose which tag belongs to which client — for their own
  agency's clients only.
- **How:** holder's Connections page → *Connect GoHighLevel* → **Share this
  sub-account** → add the client → pick each client's tag → choose where leads
  with no client's tag go → **Preview the split** → **Share and split leads**.
- **The rules:** a lead counts for the client whose tag it has. With two
  clients' tags it stays with the client it already counts for. With the keep
  switch on, a removed tag never moves a lead. Ad accounts never move a lead;
  the preview only warns when a lead came from another client's ads.
- **Limits:** the client being added must have no GoHighLevel of its own; one
  stage mapping (the holder's) serves the whole share; past months are
  recounted after every save, so reports already sent stop matching.
- **Under the hood:** every member keeps a full copy of the holder's rows;
  `contacts/opportunities.share_counted` says which copy counts
  (`src/lib/ghl/share.ts`). An hourly repair runs from `/api/cron/reports`.
- **Rolling back** to code older than migration 0035: run
  `scripts/unshare-all.ts` FIRST, while this code is live, or every former
  member counts the whole sub-account.

---

## 5 · Ad URL parameters — required for per-campaign costs

GoHighLevel does **not** natively store Meta ad IDs. Its own documented
workaround joins on campaign *names*, which breaks the moment anyone renames a
campaign. The fix is URL parameters.

In Ads Manager, on each ad, set **Website URL → URL parameters**:

```
utm_source=facebook
utm_medium=paid
utm_campaign={{campaign.name}}
campaign_id={{campaign.id}}
ad_id={{ad.id}}
ad_group_id={{adset.id}}
```

Two things to know:

- **Historical leads stay unattributed.** Contacts already in GHL have no
  campaign ID and cannot be assigned one retroactively. Per-campaign breakdowns
  begin from your first tagged campaign forward; older leads render as
  "Unattributed" rather than being dropped, so totals still reconcile.
- **Native Instant Forms bypass UTMs entirely.** If a campaign uses a Facebook
  lead form instead of a landing page, no URL parameters apply and those leads
  arrive unattributed regardless. There is one route back for those — see 5a.

The setup page's **"Campaign attribution"** health check confirms this is
actually working — it reports what fraction of recent contacts carry a campaign
ID.

### 5a · Instant Form leads — the one route back

A Lead Ad form opens inside Facebook. There is no landing page, so there are no
URL parameters and nothing above applies. What those leads do carry is a
**leadgen id**, which Meta will trade back for the ad, ad set and campaign:

```
npx tsx --env-file=.env.local scripts/repair-attribution.ts            # dry run
npx tsx --env-file=.env.local scripts/repair-attribution.ts --apply
```

It only ever fills a blank column, so it is safe to re-run, and it does 500
leads per run so it cannot exhaust the ad account's API budget and stall the
nightly sync behind it.

> 🔴 **Expect the first run to be refused.** Reading a lead submission needs the
> `leads_retrieval` permission; the system user token from § 2 has `ads_read`.
> Meta gates "what a person typed into a form" far more tightly than ad
> statistics. The script detects that specific refusal and names the scope,
> rather than reporting "0 repaired" — which would look identical to having
> nothing to repair.
>
> **Until that scope is granted, Instant Form leads cannot be attributed by any
> route.** If per-campaign reporting matters more than the form's conversion
> rate, drive those ads to a landing page instead.

Nothing is written until an Instant Form lead actually arrives through the
webhook: `contacts.facebook_lead_id` is populated on the GHL contact path and
has no historical source. Which GHL field carries the id is taken from their
merge-field documentation and **has not yet been confirmed against a live
payload** — the parser accepts several spellings for that reason.

---

## 5b · Written summaries — optional

The dashboard can draft the weekly client update. Set one environment variable:

```
ANTHROPIC_API_KEY=sk-ant-...      # console.anthropic.com/settings/keys
```

Skip it and nothing breaks — the panel says drafting is not configured, you can
still write and publish a summary by hand, and every figure on every page is
identical either way.

**What it does and does not do.** The model writes sentences; it never computes
a number. Every figure it is allowed to use is handed to it by the metrics
engine, and the finished text is checked back against that list — a number that
matches nothing is named above the draft in red before you can send it. Its
output schema has no numeric field and no verdict field at all.

**It never publishes.** Drafting and editing write a private working copy;
"Publish to client report" is a separate button, a separate endpoint and a
separate audit entry, and it freezes the text. Regenerating afterwards changes
what you see and *not* what a client holding a share link is reading. To change
that you have to publish again.

The panel is agency-only — it is absent from a client-role dashboard and from
their customise drawer, not merely hidden.

---

## 5c · Server-rendered PDF — optional, and it fixes one specific thing

```
PDF_RENDER_KEY=...            # browserless.io, or pdfshift.io
PDF_RENDER_PROVIDER=pdfshift  # only if not using browserless
```

Skip it and nothing breaks: the "Download PDF" button is absent and the print
button works exactly as before.

**What it buys is the page margin.** Chrome stamps the document title, the date,
the **source URL** and the page number into every printed page whenever its
"Headers and footers" checkbox is ticked — which is the default, and which is
deliberately unreachable from CSS and JavaScript. So the first report a client
forwards to their board carries
`dash.growthguild.us/c/<slug>/report` down the side of it. A
"please untick that box" instruction is not a fix; it will not survive one real
client. Rendering server-side removes the chrome because there is no browser
window and no print dialog.

Two things to know:

- **`NEXT_PUBLIC_APP_URL` must be a public address.** The render service fetches
  the report *from us*, so it cannot see `localhost`. That case is detected and
  reported as a configuration problem rather than hanging for thirty seconds.
  Locally, use the print button.
- **The renderer has no login**, so the URL it fetches carries a 90-second
  HMAC-signed token covering that client and that exact date range. It is
  stateless — no database row per PDF — which normally means "cannot be revoked
  early"; at ninety seconds that is a shorter window than a revocation would
  take to reach anyone. The signing key is derived from `ENCRYPTION_KEY`, so
  there is no extra secret to set.

Both buttons stay. A render service can be down or out of credits, and a report
you cannot get off the screen at all is worse than one with a footer.

---

## 5d · Scheduled report email

```
RESEND_API_KEY=...
REPORT_FROM="Growth Guild <reports@yourdomain.com>"
```

> 🔴 **No longer optional: sign-in codes go out through this same account**
> (§3, *Sign-in codes*). Without it, every login signs in with its password
> alone.

Emails clients a **link** to their report, weekly or monthly. Configured per
client on their setup page: cadence, recipients, and the hour — in *their*
timezone, so it lands at their breakfast rather than at whatever UTC hour a cron
fires.

**A link, not an attachment**, and that is the whole design. Meta restates spend
and conversions for up to 28 days, so a monthly report emailed on the 1st is
provisional for most of its life. A PDF in an inbox is frozen forever and cannot
be corrected; a share link expires, can be revoked the moment a figure turns out
to be wrong, and resolves what it shows when it is opened. The email carries the
period and the link and **no numbers at all**, for exactly that reason.

### 🔴 The sender domain is the part that cannot be skipped

`REPORT_FROM` must be on a domain you control, with **SPF, DKIM and DMARC**
published and the domain verified with the provider. This is not polish. Mail
from an unauthenticated domain is filed as spam, and a client report sitting in
a junk folder is worse than one never sent — you believe it arrived and the
client believes it never did.

A `gmail.com` sender is **rejected outright**, not merely filtered: Gmail
publishes DMARC `p=reject`. The app refuses that address before calling the
provider and says so on the panel.

### The cron

`.github/workflows/reports.yml`, hourly. Hourly is required because send hours
are per-client-timezone, and Vercel Hobby's one-run-per-day is already spent
twice over on the reconciles. Needs the same `CRON_SECRET` repo secret.

Safe at any cadence, including retries and overlapping runs: each schedule
decides for itself whether its period is complete, whether the local send hour
has passed, and whether that period already went out. The guarantee is enforced
in Postgres — a partial unique index on (client, platform, period), with the row
claimed *before* the email is sent — so two racing invocations send exactly once.

**A missed run sends one report, not a backlog.** Three weeks of downtime
produces the most recent period plus a line naming the ones that were skipped,
rather than three emails, two of which describe periods nobody can act on.

---

## 5e · Budget pacing — optional, no credentials needed

Nothing to configure and nothing to install: enter the client's agreed monthly
budget on their setup page (**Monthly budget**) and the dashboard's *Budget
pacing* panel starts measuring spend against it. Requires
`drizzle/0026_ad_budgets.sql` — or a `db:push` — to have run.

Three things worth knowing before the first number is entered:

- **Enter it in the ad account's currency.** There is deliberately no currency
  field. Pacing divides this figure against that account's spend, so a budget
  denominated in anything else is not a display problem, it is a wrong answer.
- **Each entry applies from its month onward, until a later one replaces it.**
  Raising a client from $2,000 to $4,000 in June means adding a June entry, not
  editing the March one. That is what stops a raise from silently restating
  every closed month against today's figure and turning a month that hit its
  target into one that missed by half.
- **An empty amount is a real setting**, distinct from having no entry: it
  records "no budget from this month on" while keeping the history of what was
  agreed before.

The panel is staff-only. The variance against a commercial term is an
agency-side conversation, not something a client's own dashboard should open.

The **client list** carries the book-level view of the same thing: what has been
committed and placed this month per currency, and an alphabetical list of the
clients pacing outside 10% of their own agreement. Clients with no budget on
record are counted and named as excluded rather than quietly dropped from the
total. It costs five queries for the whole book regardless of its size.
It reads the same weekday-weighted projection as *Where this month lands*, so
the two panels cannot quote different month-end figures.

### Budget delivery, in arrears

The **Budget delivery** panel (Reports tab, staff only) is the same question
asked backwards: for each of the last twelve months, what was agreed, what was
placed, and whether it landed within 10%. It is the record to have in front of
you at a renewal.

Two things it deliberately does not do:

- **It never scores the month in progress.** On the 8th, $900 of a $4,000 month
  is not a 78% shortfall, it is the 8th — and scoring it would put the loudest
  colour on the panel for the first three weeks of every month.
- **It never averages the monthly percentages.** The headline figure is total
  placed over total committed, so a $200 month cannot weigh as much as a
  $20,000 one.

A month before the client's first agreement reads "No budget" rather than 0%:
nothing was promised, so nothing was missed.

### Pacing alerts

A panel is only useful to someone who opens it, and an underspend is only
fixable while the month still has days left. So if the client has an alert
destination configured (§ the alerts panel on the same page), pacing warnings
post to the same Slack or Discord channel as the lead alerts:

| Fires when | Message |
|---|---|
| Projected to finish **20%+ under** budget | what was agreed, the projection, the gap, and what to spend per day to land on it |
| Projected to finish **20%+ over** | the same |
| **Budget spent with days still to run** | how many days are left, and that delivery stops when the account runs dry |

Everything else about it is a rule for staying quiet, because a channel that
pings daily gets muted — and it is the lead alerts, the ones with a five-minute
half-life, that are lost when it does:

- **20%, not the dashboard's 10%.** A drift between the two is visible on the
  panel and silent in the channel, so ordinary delivery lumpiness never pings.
- **At most one message a week per direction.** A client 20% underspent on the
  8th is still 20% underspent on the 9th.
- **Unless the drift reverses.** Underspending on Monday and overspending by
  Friday is a genuinely new problem, and a purely time-based cooldown would
  swallow it for a week.
- **Never inside the last 5 days of the month.** "Projected to underspend by
  $1,200" on the 30th is a post-mortem wearing an alarm's clothing. An
  exhausted budget is the exception — money already gone is worth saying on any
  day, because the account has stopped delivering either way.
- **Only during the client's working hours** (09:00–20:00 local).
- **Never when the spend figures cannot be trusted.** This is the important one:
  pacing divides *recorded* spend by the agreed budget, so a sync that has not
  run records nothing and looks exactly like an account that stopped
  delivering. An alert saying "underspending" over a broken pipe would send you
  to raise a budget that was already being spent. Whenever the platform is
  unreachable, has never synced, or is still backfilling, the alert is
  suppressed, the dashboard panel replaces its verdict with the reason, and the
  client is excluded from the book totals and named as excluded. A merely
  *stale* pipe — last sync succeeded, a few hours behind — is still trusted;
  pacing over a month is not moved by a few hours.

It runs from `/api/cron/pacing`, on the same free 3-hourly GitHub schedule as
the reconciles and deliberately after them — alerting on figures the same run
was about to correct would report a drift that no longer exists. Force one
past the working-hours gate (the cooldown still applies) with:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
  "https://<your-app>.vercel.app/api/cron/pacing?force=1"
```

---

## 5f · Self-serve plans (Stripe) — optional

An agency that signs up at `/signup` chooses a plan (Starter, Growth or Scale,
priced per client account), then starts a 14-day free trial or buys on
Stripe's own checkout page. Stripe holds the card, the subscription and the
invoices; the app keeps the plan's status in `agency_billing` (migration 0038,
§1b) and the agency sees it on its **Billing** page.

**Only agencies that sign up from now on.** Sign-up gives each new agency a
row. Agencies that existed before have none, so they never see a plan step, a
Billing page or a client limit.

```
VERISPEND_STRIPE_SECRET_KEY=sk_test_...     # Vercel (Production), and the local .env for the setup script
VERISPEND_STRIPE_WEBHOOK_SECRET=whsec_...   # Vercel (Production) only
```

| Variable | Where | What it is |
|---|---|---|
| `VERISPEND_STRIPE_SECRET_KEY` | Vercel (Production), and one line in the local `.env` | The key self-serve billing uses: a sandbox `sk_test_…` for now. **It is the on/off switch.** Unset, there is no plan step, no Billing page and no client limit, and the daily job skips. Sign-up still records each new agency, so it is asked to choose a plan as soon as the key is set. |
| `VERISPEND_STRIPE_WEBHOOK_SECRET` | Vercel (Production) only | The `whsec_…` signing secret of the webhook endpoint `https://<your-app>/api/webhooks/stripe`. The setup script prints it once. Without it every delivery is refused, and Stripe retries. |
| `VERISPEND_STRIPE_SETUP_KEY` | the local `.env` only, **never Vercel** | Optional. A broader key for the setup script alone, for live mode later. Falls back to `VERISPEND_STRIPE_SECRET_KEY`. |
| `VERISPEND_STRIPE_API_BASE` | a local shell only, **never Vercel** | Development only: the local fake Stripe, e.g. `http://127.0.0.1:12111/v1`. Ignored unless the key is a test key and the address is `localhost` or `127.0.0.1`. |

> 🔴 **Never `STRIPE_SECRET_KEY` here.** That one bills the existing agencies
> per client (`scripts/billing-setup.ts`) with a live key. Self-serve billing
> never reads it and never touches that subscription, and
> `src/lib/verispend/isolation.test.ts` fails if any of its code does.

Setting it up, in test mode:

1. Add `VERISPEND_STRIPE_SECRET_KEY` to the local `.env`.
2. `npx tsx --tsconfig tsconfig.json scripts/verispend-stripe-setup.ts` is a
   dry run: it lists what it would create and changes nothing.
3. The same with `--yes` creates the plans, the waived setup fee, the
   Customer Portal settings and the webhook endpoint, and prints the
   endpoint's `whsec_…` secret once.
4. The same with `--simulate` (test keys only) checks in a sandbox that Stripe
   accepts the billing rules, then deletes everything it made.
5. Put both variables in Vercel, apply 0038 (§1b), then deploy.

Nothing is charged at checkout. Each bill is on the 1st of the month, for the
client accounts the agency has then: every client that is not archived.
`/api/cron/verispend` runs daily and keeps Stripe's count equal to that
number, with no proration.

---

## 5g · Ask about [client] — OpenAI

"Ask about [client]" answers the team's questions from a client's own figures.
It runs on OpenAI's Responses API. Set one environment variable in Vercel:

```
OPENAI_API_KEY=sk-...      # platform.openai.com/api-keys
```

Optional, to change models without a code change (OpenAI retires models
often). Use a reasoning model from the same family — Ask always sends a
reasoning effort (medium for full answers, low for quick ones), which older
non-reasoning models refuse:

```
OPENAI_ASK_MODEL=gpt-6.2-sol        # full answers (the default)
OPENAI_ASK_QUICK_MODEL=gpt-6-luna   # quick answers, past the month's allowance (the default)
```

It is a pilot on Growth Guild's own clients only (`src/lib/ai/access.ts`) and
needs migration 0039 (§1b). Without the key the page says Ask isn't switched
on; nothing else changes. Requests are sent with `store: false`, so OpenAI
keeps no conversation between calls. Every request is recorded in `ai_usage`
with its tokens and cost (prices in `src/lib/ai/usage.ts`).

## 6 · Verify end to end

Work the health checklist on each client's setup page. Then deliberately break
things and confirm the checklist reports the *right* failure:

| Action | Expected |
|---|---|
| Revoke the GHL token | 🔴 GoHighLevel connection |
| Enter a nonexistent ad account | 🔴 Meta ad account |
| Pause the ad account | 🟡 "ads paused" — **not** red, **not** green |
| Unmap a pipeline stage | 🔴 Stage mapping |
| Send the same webhook twice | one `stage_transitions` row, not two |

That last row is the idempotency guarantee: GHL retries deliveries ~12 times
with jitter, so a redelivery must collapse rather than inflate every funnel
count downstream.

**Reconcile Meta** against Ads Manager for the same account and window — spend,
impressions, and link clicks should match. Note that summed daily reach will
*not* equal the period reach figure, and that difference is correct: reach
counts distinct people, so it cannot be added across days.

---

## Things that will bite you

- **The 11:59pm instinct is wrong.** Meta keeps restating spend and conversions
  for up to 28 days as attribution windows fill. The nightly job pulls
  *yesterday* plus a trailing 7-day re-pull and upserts, so the dashboard
  self-heals. A hard end-of-day cutoff would freeze incomplete numbers forever.
- **Reach is not additive.** Summing 30 daily values overstates monthly reach
  2–5×. Aggregate periods are queried separately.
- **Link clicks have two definitions.** `inline_link_clicks` is pinned to a
  1-day-click window and reads *lower* than the Ads Manager column. Both are
  stored; the dashboard shows the attribution-respecting one.
- **Client timezone should match the ad account timezone.** The wizard warns on
  a mismatch. If they disagree, daily rows are offset and month boundaries
  straddle.
- **Deleting a client archives it.** A hard delete would cascade into
  `stage_transitions` and destroy funnel history GHL cannot supply again.
- **Duplicate detection can only see leads that have a phone or an email.**
  On the current book that is roughly one lead in eight — the rest arrived
  through a historical import that never populated those columns. The panel
  states the denominator before it states any finding, because "2 duplicates"
  on its own reads as a fact about the pipeline when it is a fact about the
  sliver of it that can be checked.
- **The month-end forecast ignores the date picker**, deliberately: it is a
  claim about the calendar month, so it loads the calendar month. It also
  projects only spend and leads. Appointments and closes take weeks to mature,
  so pacing a month-to-date count of those forward would report the calendar as
  a decline.
- **CSV exports leave undefined values blank, never zero.** A blank cell is
  what a spreadsheet reads as "no value" and what `AVERAGE` skips; `$0.00` is
  the exact failure in the source spreadsheet this product replaced.
