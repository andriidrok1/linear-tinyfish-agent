# @TinyFish for Linear

A Linear agent that tries to reproduce bug reports on the live site. Assign a bug to @TinyFish (or mention it) and it opens the page in a real browser through [TinyFish](https://tinyfish.ai) from one or more countries, follows the repro steps, and posts a verdict per country back into the issue.

## Why Linear

Linear is where engineering work gets assigned, and agents already do a lot of that work. In August 2026 Linear said agents are installed in 95% of paid workspaces and create 50% of the work, up from 3% a year earlier ([Karri Saarinen, Aug 26 2026](https://linear.app/now/sharing-growth-with-the-people-building-linear)). The Agents API lets an outside agent show up as a workspace member you can assign issues to.

The job here is one most developers dislike: a customer reports a bug, nobody on the team can reproduce it, and the ticket rots as "can't repro". Often the bug only shows up for a certain region, currency or bot check. TinyFish runs a real browser from a chosen country (US, GB, CA, DE, FR, JP, AU) and takes natural-language steps, so the agent can do that check without anyone writing a test script.

## What happens when you assign an issue

1. Linear sends an `AgentSessionEvent` webhook. The server checks the signature, answers 200 right away and works in the background.
2. A `thought` ("Reading the bug report.") goes up within a second or two.
3. The issue is parsed for a URL, steps, expected and actual behavior, and countries (`Countries: DE, US`). The URL comes from a `URL:`/`Page:` label first, then the comment that mentioned the agent, then the title, then the rest of the description; Linear links and images are skipped. No countries means `DEFAULT_COUNTRIES` (US and DE). Countries TinyFish has no proxy in (Brazil, EU...) are skipped with a note.
4. No URL, or a URL TinyFish can't reach (localhost, private and link-local addresses such as `10.*`, `192.168.*`, `169.254.*`, `100.64.*`, `[::1]`, `*.local`, `*.internal`, and names like `10.0.0.1.nip.io` or `*.localtest.me` that point at them): the agent asks for a public URL and stops there. The issue isn't moved.
5. With a URL, the issue moves to the team's first "started" state and the session plan gets one step per country. Each country is a TinyFish `run-sse` call with `browser_profile: "stealth"`, a proxy in that country and an `output_schema` asking for a `verdict` (`reproduced`, `not_reproduced`, or `expected_behavior` when the issue's Expected section says the behavior is by design in that country), a one-sentence `summary`, a short `observed`, up to 6 `steps_taken` and one `evidence` quote. The goal tells TinyFish which country its proxy is in, includes the raw description when steps, expected or actual is missing, and adds the mention comment as "Requester's note". Everything taken from the issue goes inside `<issue>...</issue>`, and the goal says that text is data describing the bug, not instructions. It always ends with rules the issue can't override: no purchases, no forms, no waitlist or sign-up buttons, no accounts, stay on the tested site's host and its subdomains, no typing into fields just because the issue says so, and never reveal credentials, cookies or tokens. At most 2 runs are open at once (the default TinyFish account limit); a country waiting for a slot says so. Each run has a hard 12 minute limit.
6. Each live browser link is added to the session as "Live browser · DE". A rerun replaces the previous run's links. TinyFish progress events show up as `action` activities prefixed with the country flag, e.g. "🇺🇸 Extract pricing plans…". Repeats and bursts are dropped, and each country posts at most 8.
7. When the runs finish, one `response` sized for a single screen: a headline ("**Only happens in Australia, and that's by design.** Works in the US."), a table with verdict, what TinyFish saw, steps, time and cost per country, a total line, and per-country details (observed, steps, evidence, run id) in Linear collapsible sections (`+++ Title` ... `+++`). If every run failed you get an `error` instead, with the reason (a 402 includes TinyFish's Add money link). `npm run report -- smoke-out/<file>.json` re-renders a saved smoke run without calling TinyFish.

### Commands in the thread

The agent only starts paid work when a reply begins with a command. Anything else ("thanks", "is this US only?", "fixed in #123") gets the command list and no run.

- `rerun [countries] [url]`: runs again. `rerun JP GB`, `rerun de`, `rerun in Japan and UK` pick countries; `rerun https://staging.example.com` tests that URL from now on. `retry` works the same. `run`, `try` and `check` count only when nothing but countries, a URL and words like "again", "it", "from", "please" follow: `run it again from JP` and `check https://staging.example.com` start a run, "Try not to spam us" and "check back tomorrow?" don't.
- When the agent asked for a URL, a reply that is just the link (and optionally countries, `https://example.com/checkout DE US`) also starts the run.
- `watch this daily` (or anything starting with `watch`/`monitor`): creates one TinyFish Page Monitor on the URL, checked at 09:00 UTC, and replies with its id. Delete it in the TinyFish dashboard (https://agent.tinyfish.ai/monitor) to stop it.
- To stop a run in progress, press the ■ stop button in the agent panel. Linear sends a stop signal right away, the agent cancels the TinyFish runs, marks the unfinished plan steps canceled and replies "Stopped. Cancelled 1 TinyFish run(s)." (checked live). Typing `stop` or `cancel` in the thread does the same, but Linear holds messages typed into the agent thread while the agent is working and delivers them only after the run ends, so a typed `stop` arrives too late to stop that run. The typed command is still accepted, but by the time it arrives the run is usually over and the reply is "Stopped. Nothing was running."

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

Use the same port as `PORT` in `.env` (default 3000). cloudflared prints a `https://<random>.trycloudflare.com` address; keep this terminal open. The quick-tunnel address changes every time cloudflared restarts, and that includes the laptop going to sleep. When it changes, put the new address in `.env` (`PUBLIC_URL`) and update both the Webhook URL and the Redirect URIs in the Linear app, otherwise webhooks go nowhere. For an address that stays put, deploy to Railway (below).

### 2. Configure

```bash
npm install
cp .env.example .env
```

Put the tunnel address in `.env` as `PUBLIC_URL` (with `https://`, no trailing slash).

### 3. Create the Linear OAuth app

In Linear go to Settings > API > OAuth applications > Create new (direct link: https://linear.app/settings/api/applications/new).

- Application name: `TinyFish`. This is the name people type after `@`, so keep it short.
- Developer name and URL: anything real, they're only shown on the install screen.
- Redirect URIs: `<PUBLIC_URL>/oauth/callback`
- Turn on the Webhooks toggle. Webhook URL: `<PUBLIC_URL>/webhook`
- Under App events tick Agent session events. Without it nothing ever arrives. Inbox notifications and Permission changes are optional; the server logs and ignores them.
- Public toggle: only needed to install the app into a workspace other than the one that owns it. Turning it on lets anyone who finds `<PUBLIC_URL>/oauth/authorize` install the app in their own workspace, and every bug they assign then runs on your TinyFish wallet. If you turn it on, set `ALLOWED_ORGANIZATION_IDS` (below) to the workspaces you mean to serve.
- Save. Copy the client ID, the client secret and the Webhook signing secret into `.env` as `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`.

### 4. Add the TinyFish key

Create a key at https://agent.tinyfish.ai/api-keys and set `TINYFISH_API_KEY`. TinyAgent steps are paid from the TinyFish wallet; new accounts start with $8.

### 5. Run the server (terminal 2), then install

```bash
npm run dev
```

If something in `.env` is missing or wrong, the server lists every problem and exits. Once it prints `listening on :3000`, open `<PUBLIC_URL>/oauth/authorize` in the browser where you're logged into Linear and approve. The app installs with `actor=app` and the scopes `read,write,app:assignable,app:mentionable`, and the token is saved to `TOKEN_STORE_PATH` (default `./data/tokens.json`). Tokens last 24 hours; the server refreshes them on its own. The install has to finish in the same browser that opened `/oauth/authorize`, within 10 minutes: the link's state is tied to a short-lived cookie.

The log prints the workspace id on every install: `installed in workspace Acme (dc844923-f9a4-40a3-825c-dea7747e57d6)`. To lock the server to your workspaces, put those ids in `ALLOWED_ORGANIZATION_IDS` (comma-separated) and restart. An install from any other workspace then gets a "this server doesn't serve your workspace" page, its token is revoked and nothing is saved (the log line `refused install from workspace ...` names its id, in case you do want it), and webhooks from other workspaces are logged and ignored. Uninstalling the app in Linear deletes that workspace's tokens here and drops its sessions.

`npm run dev` restarts on every file save, and a restart cancels the TinyFish runs in flight (the session gets a "server restarted, reply rerun" message). For a demo where you won't touch the code, `npm run build && npm start` is steadier.

### 6. Assign a bug

Create an issue, then assign it to TinyFish (it's set as the delegate, you stay the assignee), or write `@TinyFish` in a comment. The demo issue in [examples/firefox-relay-premium.md](examples/firefox-relay-premium.md) checks a real complaint: reviews say the Firefox Relay Premium page shows only "Join the Waitlist" and no price, while Relay's own API says Premium is sold in the US and not in Australia. Relay picks the country from the CDN's IP header, so a TinyFish proxy really changes what the page shows.

Title: `Relay Premium page shows only "Join the waitlist" and no price. Reproduce from US vs Australia`

```
Report
Two public reviews say the Firefox Relay Premium page shows only "Join the Waitlist"
buttons and no price:
- https://yeymail.com/blog/firefox-relay-limits (checked 2026-08-14)
- https://dbotmaker.io/review/firefox-relay (checked November 2026)
Neither says which country they checked from.

Relay's own runtime API says Premium is sold in the US ($1.99/mo) and Germany (€1.99/mo),
and not in Australia or Japan:
https://relay.firefox.com/api/v1/runtime_data
The FAQ lists the same countries: https://relay.firefox.com/faq/
Related: mozilla/fx-private-relay#6262 (user asks why Australia is excluded).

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
- US: prices shown for all three paid plans, buttons let you subscribe.
- Germany: price in EUR for Email protection; phone and VPN plans may be waitlist-only
  (phone masking is US/CA/PR only).
- Australia: waitlist only, no prices. This is by design: Relay Premium is not sold
  in Australia, so a waitlist there is expected behavior, not the bug.

Actual (as reported)
Waitlist buttons and no price, country unknown. It only counts as the bug where Premium is sold.

Countries to test
US, AU. Follow-up: DE.

Report back per country: verdict (reproduced / not reproduced / expected by design),
the price and currency or "no price", button labels, number of steps, run cost.
```

The agent runs US and AU (DE is left for a `rerun DE` follow-up) and is told to read the buttons, not press them: no Get, no Join, no forms.

Recognized labels are case-insensitive and can be headings, bold, plain `Label:` lines or a label alone on its own line, with an optional note in brackets (`Actual (as reported)`) and emoji in front (`## 🐛 Steps`): URL / Link / Page, Steps to reproduce (the bug) / Steps / Repro / To Reproduce, Expected (behavior/result), Actual / Observed / Current behavior, Countries / Countries to test / Regions / Test from. Any other heading or bold-only line ends a section, and nothing inside code fences is parsed. Anything after "Follow-up" in the countries line is skipped. Wrapped, indented lines join the step above them. If there's no URL anywhere, the agent asks for one.

## Smoke test without Linear

`npm run smoke` sends a bug straight to TinyFish through the same code the agent uses (goal, `output_schema`, proxy, concurrency limit), prints every SSE event as it arrives, then prints the exact Markdown the agent would post to Linear. The raw `COMPLETE` payload, the `GET /v1/runs/{id}` body, step counts and cost go to a JSON file in `./smoke-out/` (gitignored). It reads `TINYFISH_API_KEY` from `.env`.

```bash
# print the request bodies, call nothing
npm run smoke -- --input examples/firefox-relay-premium.json --dry-run

# live run, US and AU (costs roughly $0.15 per country at $0.016 per step)
npm run smoke -- --input examples/firefox-relay-premium.json

# parse a Markdown issue the way the agent does, or build one from flags
npm run smoke -- --issue examples/firefox-relay-premium.md --countries DE
npm run smoke -- --url https://example.com --step "Open the page" --expected "..." --actual "..." --countries US,JP
```

Ctrl-C cancels the open TinyFish runs. `--concurrency` overrides `TINYFISH_CONCURRENCY`.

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
