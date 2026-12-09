# @TinyFish for Linear

Assign a bug in Linear to @TinyFish. It opens the page in real browsers from the countries you pick and posts back whether it reproduces, with steps and cost.

![Verdict in Linear](docs/verdict.png)

Links: Full uncut run: {RECORDING_URL} · 75 s demo: {VIDEO_URL} · Live instance: https://web-production-6584b901.up.railway.app

## Why Linear

Linear is where engineering work gets assigned, and agents are first-class there: you delegate an issue to an agent the same way you hand it to a teammate. Linear's [agent directory](https://linear.app/integrations/agents) has no TinyFish agent yet.

The job is one developers put off. A customer reports a bug, nobody on the team sees it, and the ticket sits as "can't reproduce". When the bug depends on region, locale or network, checking it by hand means VPNs and guesswork. Testifly, which is in the directory, runs E2E tests someone already wrote. TinyFish takes the bug report in plain English and checks it in a real browser from the countries you pick.

## Why it's good for TinyFish

- Every assignment is a paid TinyAgent run: steps x $0.016. The Firefox Relay demo below took 10 steps across two countries, $0.16.
- `watch this daily` turns a one-off check into a recurring TinyFish Monitor.
- It puts TinyFish inside a tool that more than 40,000 companies pay for ([Linear, Aug 2026](https://linear.app/now/sharing-growth-with-the-people-building-linear)).

## What's next

- When the issue moves to Done, re-run the repro on the live site and reopen the issue if the bug is still there.
- A Monitor that opens a Linear issue on its own when the page changes. Today Monitor results stay in the TinyFish dashboard.
- Reproduce bugs behind a login with TinyFish Vault and browser profiles, so credentials never go into the issue text.

## How it works

1. You assign an issue to TinyFish (or write `@TinyFish` in a comment). Linear sends a webhook.
2. The agent reads the URL, steps, expected and actual behavior, and countries from the issue. No countries means US and DE.
3. For each country it starts a TinyFish browser run with a proxy in that country. A "Watch live" link and one live browser link per country show up in the issue while it works.
4. TinyFish follows the steps, reads the page without clicking buy, sign-up or waitlist buttons, and returns a verdict: reproduced, not reproduced, or by design (when the issue or the site itself says the behavior is intended there).
5. The agent posts one reply: a headline, a table per country with what TinyFish saw, steps, time and cost, and collapsible details.
6. Reply `rerun JP` to try other countries, or `watch this daily` to keep an eye on the page.

## Setup

You need:

- Node 22.12 or newer (`nvm use` picks the version in `.nvmrc`)
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) for a public HTTPS address while running locally (or deploy to Railway, below)
- a Linear workspace where you are an admin
- a TinyFish API key

The order matters: the tunnel address goes into both `.env` and the Linear app, and the server has to be running before you authorize, because Linear redirects back to it.

### 1. Start a tunnel (terminal 1)

```bash
cloudflared tunnel --url http://localhost:3000
```

Use the same port as `PORT` in `.env` (default 3000). cloudflared prints a `https://<random>.trycloudflare.com` address; keep this terminal open. The address changes every time cloudflared restarts, including after the laptop sleeps. When it changes, update `PUBLIC_URL` in `.env` and both the Webhook URL and the Redirect URIs in the Linear app. For an address that stays put, deploy to Railway.

### 2. Configure

```bash
npm install
cp .env.example .env
```

Put the tunnel address in `.env` as `PUBLIC_URL` (with `https://`, no trailing slash).

### 3. Create the Linear OAuth app

In Linear go to Settings > API > OAuth applications > Create new (https://linear.app/settings/api/applications/new).

- Application name: `TinyFish`. This is the name people type after `@`, so keep it short.
- Developer name and URL: anything real, they're only shown on the install screen.
- Redirect URIs: `<PUBLIC_URL>/oauth/callback`
- Turn on the Webhooks toggle. Webhook URL: `<PUBLIC_URL>/webhook`
- Under App events tick Agent session events. Without it nothing ever arrives. Inbox notifications and Permission changes are optional; the server ignores them.
- Public toggle: only needed to install into a workspace other than the one that owns the app. With it on, anyone who finds `<PUBLIC_URL>/oauth/authorize` can install the app and spend your TinyFish wallet, so also set `ALLOWED_ORGANIZATION_IDS` (see [Locking the server to your workspaces](#locking-the-server-to-your-workspaces)).
- Save. Copy the client ID, the client secret and the Webhook signing secret into `.env` as `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`.

### 4. Add the TinyFish key

Create a key at https://agent.tinyfish.ai/api-keys and set `TINYFISH_API_KEY`. TinyAgent steps are paid from the TinyFish wallet; new accounts start with $8.

### 5. Run the server (terminal 2), then install

```bash
npm run dev
```

If something in `.env` is missing or wrong, the server lists every problem and exits. Once it prints `listening on :3000`, open `<PUBLIC_URL>/oauth/authorize` in the browser where you're logged into Linear and approve. Finish in that same browser within 10 minutes (the link's state is tied to a short-lived cookie). The token is saved to `TOKEN_STORE_PATH` (default `./data/tokens.json`) and refreshed on its own.

`npm run dev` restarts on every file save, and a restart cancels the TinyFish runs in flight. For a demo, `npm run build && npm start` is steadier.

### 6. Assign a bug

Create an issue, then assign it to TinyFish (it becomes the delegate, you stay the assignee), or write `@TinyFish` in a comment. The demo issue in [examples/firefox-relay-premium.md](examples/firefox-relay-premium.md) checks a real complaint: two reviews say the Firefox Relay Premium page shows only "Join the Waitlist" and no price, without saying where they looked. Relay picks the country from the CDN's IP header, so a TinyFish proxy really changes what the page shows.

Title: `Relay Premium page shows only "Join the Waitlist" and no price`

```
Report
Two public reviews say the Firefox Relay Premium page shows only "Join the Waitlist"
buttons and no price:
- https://yeymail.com/blog/firefox-relay-limits (checked 2026-08-14)
- https://dbotmaker.io/review/firefox-relay (checked November 2026)
Neither says which country they checked from.

URL
https://relay.firefox.com/premium/

Steps
1. Open https://relay.firefox.com/premium/ in a fresh browser session.
2. Wait for the page to finish loading (prices load client-side).
3. Scroll to the plans table ("Protect your identity (and your inbox) with Firefox Relay").
4. For each paid plan (Email protection, Email & phone protection, Add VPN protection),
   note the price and currency, and whether the button says "Get…" or "Join the Waitlist".
5. Switch between monthly and yearly billing if a toggle is shown, and note both prices.
6. Read the "Relay Premium is available in…" sentence on the page.
Do not click any purchase or waitlist button and do not fill in any form.

Expected
Premium plans show a price and a way to subscribe.

Actual (as reported)
"Join the Waitlist" buttons and no price.

Countries to test
US, AU
```

The issue doesn't say where Premium is sold or whether a waitlist is intended. The agent runs US and AU, reads the page's own "available in…" sentence, and only calls the result "by design" if the page says so. It reads the buttons and never presses them. `rerun DE` adds Germany afterwards.

## Verify a fix on prod

When a fix has shipped, the same agent can check that it is actually live, from several countries if you want. It runs the steps from the issue exactly like a repro, but reports the result the other way round.

Verify mode turns on when either is true:

- the comment that mentions the agent (or the issue title) says "verify" and, within a few words, "fix", "fixed", "prod", "production" or "live": `@TinyFish verify the fix`, `@TinyFish verify on prod from AU`;
- the issue has a `Fixed in` section (also `Fix`, `Fixed by`, `Resolved in`) or a GitHub/GitLab PR link, and the word "verify" appears anywhere in the title, description or mention.

Otherwise it is a normal repro. In a thread, a reply starting with `verify` (`verify the fix in AU`) runs in verify mode, and later `rerun`s stay in it. The issue's state doesn't matter, and a PR link is never taken as the page to test. See `examples/verify-fix.md` for an issue that triggers it.

The plan says "Verify fix in US", and the verdict reads ✅ Fix is live (TinyFish didn't see the reported behavior), ❌ Still broken (it did) or ℹ️ By design (as in a repro). The headline sums it up: "**Fix is live in the US and Australia.**" or "**Still broken in Australia.** Fix is live in the US." The table, Total line, per-country details and reply hint are the same as for a repro.

## Watch live

Each check gets one page with every country side by side: the live browser of each run (view only, a transparent layer stops clicks reaching the remote browser), the step TinyFish is on in large text, and the earlier steps with their time. When a country finishes, its browser is replaced by a card with the same verdict badge as the Linear report, the one-line summary, steps and cost. The link is the first item in the agent session's links, labelled "Watch live (US + AU)" ("Watch live" for more than 3 countries), and it's in the first thought too.

The URL is `<PUBLIC_URL>/live/<token>`, where the token is 16 random bytes, made per check and not derived from the issue or session. The page holds the issue title and what TinyFish reports, nothing else from the issue. It polls `/live/<token>/state.json` every second until all countries are done, and keeps showing the final cards for 2 hours after the check ends; after that, or after a restart (state is in memory), the link answers 404. Responses are `no-store` and `noindex`, and the CSP only allows framing `*.tinyfish.io`. If TinyFish's stream ever refuses to be framed, the panel stays blank and the "open ↗" link next to the country still opens it in a tab.

## Commands in the thread

Paid work starts only when a reply begins with a command. Anything else ("thanks", "fixed in #123") gets the command list and no run.

- `rerun [countries] [url]` (or `retry`): runs again. `rerun JP GB`, `rerun in Japan and UK`, `rerun https://staging.example.com` (tests that URL from now on). `run`, `try` and `check` count only when nothing but countries, a URL and words like "again", "it", "from", "please" follow: `run it again from JP` starts a run, "check back tomorrow?" doesn't.
- `verify` (`verify the fix`, `verify the fix in AU`): runs again in verify-fix mode, see [Verify a fix on prod](#verify-a-fix-on-prod).
- When the agent asked for a URL, a reply that is just the link (optionally with countries, `https://example.com/checkout DE US`) starts the run.
- `watch this daily` (or anything starting with `watch`/`monitor`): creates a TinyFish Page Monitor on the URL, checked at 09:00 UTC, and replies with its id. Delete it in the TinyFish dashboard (https://agent.tinyfish.ai/monitor) to stop it.
- To stop a run, press the ■ stop button in the agent panel. The agent cancels the TinyFish runs and replies "Stopped. Cancelled 1 TinyFish run(s)." Typing `stop` or `cancel` also works in principle, but Linear holds messages typed into the agent thread until the run ends, so a typed `stop` usually arrives too late ("Stopped. Nothing was running.").

## Smoke test without Linear

`npm run smoke` sends a bug straight to TinyFish through the same code the agent uses (goal, `output_schema`, proxy, concurrency limit), prints every SSE event, then prints the Markdown the agent would post to Linear. The raw `COMPLETE` payload, the `GET /v1/runs/{id}` body, step counts and cost go to a JSON file in `./smoke-out/` (gitignored). It reads `TINYFISH_API_KEY` from `.env`.

```bash
# print the request bodies, call nothing
npm run smoke -- --input examples/firefox-relay-premium.json --dry-run

# live run, US and AU (costs roughly $0.15 per country at $0.016 per step)
npm run smoke -- --input examples/firefox-relay-premium.json

# parse a Markdown issue the way the agent does, or build one from flags
npm run smoke -- --issue examples/firefox-relay-premium.md --countries DE
npm run smoke -- --url https://example.com --step "Open the page" --expected "..." --actual "..." --countries US,JP
```

Ctrl-C cancels the open TinyFish runs. `--concurrency` overrides `TINYFISH_CONCURRENCY`. `npm run report -- smoke-out/<file>.json` re-renders a saved run without calling TinyFish.

## Environment

| Variable | Required | Notes |
|---|---|---|
| `PUBLIC_URL` | yes | Public HTTPS base URL (`https://...`), no trailing slash |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | yes | From the OAuth app |
| `LINEAR_WEBHOOK_SECRET` | yes | Webhook signing secret from the OAuth app |
| `TINYFISH_API_KEY` | yes | |
| `PORT` | no | Default 3000 |
| `TOKEN_STORE_PATH` | no | Default `./data/tokens.json` |
| `DEFAULT_COUNTRIES` | no | Default `US,DE`. Any of US GB CA DE FR JP AU |
| `TINYFISH_CONCURRENCY` | no | Default 2, the pay-as-you-go limit |
| `ALLOWED_ORGANIZATION_IDS` | no | Comma-separated Linear workspace ids this server serves. Unset: any workspace that installs the app. Set it if the app is Public |
| `LOG_REQUESTS` | no | Debug: set to `1` to log every incoming request |
| `TINYFISH_BASE_URL` | no | Debug: point the TinyFish client at another host (default `https://agent.tinyfish.ai`) |

## Deploying to Railway

Create a service from the repo. Railway runs `npm run build` and sets `PORT`. Set the variables above, with `PUBLIC_URL` as the Railway domain including `https://`, and put that domain into the Linear app's Redirect URIs and Webhook URL. Railway's disk is wiped on redeploy, so add a volume mounted at `/data` and set `TOKEN_STORE_PATH=/data/tokens.json`, otherwise you reinstall after every deploy. For the health check use `GET /` (it answers 200). Runs take minutes, which is why this is a long-lived Node process and not a serverless function.

A redeploy cancels the TinyFish runs in flight and tells each session to rerun, but only if the process gets time to do it. Two settings make that work:

- Start command `exec node dist/index.js`. `railway.json` sets it; if your service ignores that file, put it in Settings > Deploy > Custom Start Command. Railway runs the start command in a shell and sends SIGTERM to that shell. Without `exec` (and that includes the default `npm start`, where npm starts yet another shell) the signal stops at the shell and node is killed without running its shutdown.
- Variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20`. Railway's default is 0: SIGKILL right after SIGTERM. Shutdown needs up to about 16.5 s, because a run started just before the signal can take up to 15 s to report its id so it can be cancelled.

## Troubleshooting

- Nothing arrives when you assign or mention TinyFish: check that Agent session events is ticked under App events in the Linear app. Start the server with `LOG_REQUESTS=1` to see every request; if no `POST /webhook` shows up, Linear isn't sending (wrong Webhook URL, tunnel restarted with a new address, or the event box isn't ticked).
- `rejected webhook: signature mismatch` in the log: `LINEAR_WEBHOOK_SECRET` doesn't match. Re-copy the Webhook signing secret from the Linear app and restart.
- `the app isn't installed there` in the log: a webhook came from a workspace with no saved token (fresh deploy without a volume, deleted `tokens.json`, or a second workspace). Open `<PUBLIC_URL>/oauth/authorize` while logged into that workspace. The session stays silent in Linear because there is no token to reply with.
- `Port 3000 is in use`: another server is running, or set `PORT` (and restart cloudflared on the same port).
- `refused install from workspace ...` or `ignoring webhook ... not in ALLOWED_ORGANIZATION_IDS`: that workspace isn't on the list. Add the id from the log line if it should be served.
- `rejected webhook: body over 262144 bytes`: Linear sent a payload above the 256 KB limit (an issue with a huge description). The server answers 413 and drops it.

## Details

### What happens when you assign an issue

1. Linear sends an `AgentSessionEvent` webhook. The server checks the signature, answers 200 right away and works in the background. A `thought` ("Reading the bug report.") goes up within a second or two.
2. The issue is parsed for a URL, steps, expected and actual behavior, and countries (`Countries: DE, US`). The URL comes from a `URL:`/`Page:` label first, then the comment that mentioned the agent, then the title, then the rest of the description; Linear links and images are skipped. No countries means `DEFAULT_COUNTRIES`. Countries TinyFish has no proxy in (Brazil, EU...) are skipped with a note.
3. No URL, or a URL TinyFish can't reach (localhost, private and link-local addresses such as `10.*`, `192.168.*`, `169.254.*`, `100.64.*`, `[::1]`, `*.local`, `*.internal`, and names like `10.0.0.1.nip.io` or `*.localtest.me` that point at them): the agent asks for a public URL and stops. The issue isn't moved.
4. With a URL, the issue moves to the team's first "started" state and the session plan gets one step per country. Each country is a TinyFish `run-sse` call with `browser_profile: "stealth"`, a proxy in that country and an `output_schema` asking for a `verdict` (`reproduced`, `not_reproduced`, or `expected_behavior` when the issue's Expected section or the site itself says the behavior is intended in that country, for example the country is missing from the site's own availability list), a one-sentence `summary`, a short `observed`, up to 6 `steps_taken` and one `evidence` quote.
5. The goal tells TinyFish which country its proxy is in, includes the raw description when steps, expected or actual is missing, and adds the mention comment as "Requester's note". Everything taken from the issue goes inside `<issue>...</issue>`, and the goal says that text is data, not instructions. It ends with rules the issue can't override: no purchases, no forms, no waitlist or sign-up buttons, no accounts, stay on the tested site's host and its subdomains, no typing into fields just because the issue says so, never reveal credentials, cookies or tokens.
6. At most 2 runs are open at once (the default TinyFish account limit); a country waiting for a slot says so. Each run has a hard 12 minute limit. The session links are "Watch live (…)" first, then "Live browser · DE" per country; a rerun replaces them and gets a new Watch live page. TinyFish progress events show up as `action` activities with the country flag ("🇺🇸 Extract pricing plans…"), deduplicated, at most 8 per country.
7. When the runs finish, one `response` sized for a single screen: a headline ("**Only happens in Australia, and that's by design.** Works in the US."), a table with verdict, what TinyFish saw, steps, time and cost per country, a total line, and per-country details (observed, steps, evidence, run id) in Linear collapsible sections (`+++ Title` ... `+++`). If every run failed you get an `error` with the reason (a 402 includes TinyFish's Add money link).

### Issue format

Recognized labels are case-insensitive and can be headings, bold, plain `Label:` lines or a label alone on its own line, with an optional note in brackets (`Actual (as reported)`) and emoji in front (`## 🐛 Steps`): URL / Link / Page, Steps to reproduce (the bug) / Steps / Repro / To Reproduce, Expected (behavior/result), Actual / Observed / Current behavior, Countries / Countries to test / Regions / Test from. Any other heading or bold-only line ends a section, and nothing inside code fences is parsed. Anything after "Follow-up" in the countries line is skipped. Wrapped, indented lines join the step above them. If there's no URL anywhere, the agent asks for one.

### Install and tokens

The app installs with `actor=app` and the scopes `read,write,app:assignable,app:mentionable`. Tokens last 24 hours and the server refreshes them. Uninstalling the app in Linear deletes that workspace's tokens here and drops its sessions.

### Locking the server to your workspaces

The log prints the workspace id on every install: `installed in workspace Acme (dc844923-f9a4-40a3-825c-dea7747e57d6)`. Put those ids in `ALLOWED_ORGANIZATION_IDS` (comma-separated) and restart. An install from any other workspace then gets a "this server doesn't serve your workspace" page, its token is revoked and nothing is saved (the log line `refused install from workspace ...` names its id), and webhooks from other workspaces are logged and ignored.

## Development

```bash
npm test        # vitest, everything external is mocked
npm run build   # tsc to dist/
npm run smoke -- --input examples/firefox-relay-premium.json --dry-run
```

Code layout:

- `src/index.ts`, `src/main.ts`: startup checks, wiring, graceful shutdown
- `src/config.ts`: env validation
- `src/server.ts`: HTTP routes (`/`, `/oauth/authorize`, `/oauth/callback`, `/webhook`)
- `src/signature.ts`: Linear webhook signature and timestamp check
- `src/oauth.ts`: install flow, token file, refresh
- `src/parse.ts`: issue text and `promptContext` to a bug report
- `src/agent.ts`: session flow, TinyFish events to Linear activities
- `src/repro.ts`: TinyFish goal, request body, output schema, final report
- `src/run.ts`: one TinyFish run per country (stream, COMPLETE, step count), shared by the agent and the smoke script
- `src/tinyfish.ts`: TinyFish API client and SSE parser
- `src/linear.ts`: the few Linear calls the agent makes
- `scripts/smoke.ts`: `npm run smoke`, the TinyFish path without Linear

## Limits and known gaps

- Cost is `num_of_steps x $0.016`, the pay-as-you-go TinyAgent price on https://www.tinyfish.ai/pricing. The SSE `COMPLETE` event has no step count, so the agent reads it from `GET /v1/runs/{id}` afterwards. Accounts on legacy credit plans or contract rates pay something else; the number in Linear would be wrong for them.
- TinyFish's API reference lists 7 proxy countries (US, GB, CA, DE, FR, JP, AU), while its FAQ says any ISO code works. The agent only accepts the 7 from the API reference.
- The parser is regex-based, no LLM. Free-prose issues are passed to TinyFish as the raw description (capped at 3000 characters), and TinyFish handles loose instructions reasonably well, but labeled sections work better.
- `watch this daily` uses a Page Monitor, which compares the page's text between checks and judges changes against the bug. It does not replay the repro steps in a browser. Results land in the TinyFish dashboard; nothing is posted back to Linear yet, because that needs a public webhook endpoint with its own auth.
- Session state (the parsed bug, running runs, the monitor id) lives in memory. After a restart, a follow-up rebuilds the bug from the issue with its own countries, but countries or URLs picked in an earlier follow-up are forgotten, and so is the monitor id (a second `watch` would create a second monitor). The "rerun XX" hint at the end of the report then only knows the issue's own countries and the current run, so it may suggest a country an earlier run already covered. A restart mid-run cancels the run and asks for a rerun.
- One JSON file for tokens, one process. Fine for a few workspaces, not for a fleet.
- The private-URL check is a convenience that answers early with a clear message. It looks at the URL text only and doesn't resolve DNS. TinyFish's browser runs in TinyFish's cloud, not on this server's network, so it can't open your localhost or office network either way.
- Webhook bodies are capped at 256 KB and must arrive within 10 s. Requests without a well-formed `Linear-Signature` are refused before the body is read.
- No screenshots in the report. TinyFish has per-step screenshots on `GET /v1/runs/{id}`, but those URLs need a TinyFish session to open, so they'd be dead links for most Linear users. The live browser link expires after 24 hours.
- Login-gated sites need credentials in the issue text, which then end up in TinyFish's run log. TinyFish Vault and browser profiles would fix that but aren't wired in.
- Linear's Agents API is a Developer Preview and the plan API a technology preview; field names may change.
