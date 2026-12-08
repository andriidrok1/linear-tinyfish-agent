# @TinyFish for Linear

A Linear agent that tries to reproduce bug reports on the live site. Assign a bug to @TinyFish (or mention it) and it opens the page in a real browser through [TinyFish](https://tinyfish.ai) from one or more countries, follows the repro steps, and posts a verdict per country back into the issue.

## Why Linear

Linear is where engineering work gets assigned, and agents already do a lot of that work. In August 2026 Linear said agents are installed in 95% of paid workspaces and create 50% of the work, up from 3% a year earlier ([Karri Saarinen, Aug 26 2026](https://linear.app/now/sharing-growth-with-the-people-building-linear)). The Agents API lets an outside agent show up as a workspace member you can assign issues to.

The job here is one most developers dislike: a customer reports a bug, nobody on the team can reproduce it, and the ticket rots as "can't repro". Often the bug only shows up for a certain region, currency or bot check. TinyFish runs a real browser from a chosen country (US, GB, CA, DE, FR, JP, AU) and takes natural-language steps, so the agent can do that check without anyone writing a test script.

## What happens when you assign an issue

1. Linear sends an `AgentSessionEvent` webhook. The server checks the signature, answers 200 right away and works in the background.
2. A `thought` goes up within a second or two, then the issue moves to the team's first "started" state.
3. The issue is parsed for a URL, steps, expected and actual behavior, and countries (`Countries: DE, US`). No countries means `DEFAULT_COUNTRIES` (US and DE).
4. The session plan gets one step per country. Each country is a TinyFish `run-sse` call with `browser_profile: "stealth"`, a proxy in that country and an `output_schema` asking for `reproduced`, `observed`, `expected`, `steps_taken`, `evidence`. At most 2 runs are open at once, the default TinyFish account limit.
5. Each live browser link is added to the session as "Live browser · DE". TinyFish progress events show up as `action` activities (repeats and bursts are dropped so the thread stays readable).
6. When the runs finish, one `response` lists the verdict per country, what TinyFish saw, the steps it took, run time and cost. If every run failed you get an `error` instead, with the reason.

Follow-ups in the same thread:

- `rerun` runs again with the same countries. `rerun JP GB` (or "try from Japan") uses those instead.
- `watch this daily` creates a TinyFish Page Monitor on the URL, checked at 09:00 UTC, and replies with its id.
- Stop (the Linear stop button) cancels the TinyFish runs and posts nothing more.

## Setup

You need Node 24+, a Linear workspace where you are an admin, and a TinyFish API key.

### 1. Start the server and a tunnel

```bash
npm install
cp .env.example .env
cloudflared tunnel --url http://localhost:3000
```

cloudflared prints a `https://<random>.trycloudflare.com` address. Put it in `.env` as `PUBLIC_URL`. The quick-tunnel address changes every time you restart cloudflared, so you'd have to update the Linear app too.

### 2. Create the Linear OAuth app

In Linear go to Settings > API > OAuth applications > Create new (direct link: https://linear.app/settings/api/applications/new).

- Application name: `TinyFish`. This is the name people type after `@`, so keep it short.
- Developer name and URL: anything real, they're only shown on the install screen.
- Callback URLs: `<PUBLIC_URL>/oauth/callback`
- Turn on Webhooks. Webhook URL: `<PUBLIC_URL>/webhook`
- Under the webhook event categories tick Agent session events (it's at the bottom). Inbox notifications and Permission changes are optional; the server logs and ignores them.
- Save. Copy the client ID, client secret and the webhook signing secret into `.env` as `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`.

### 3. Add the TinyFish key

Create a key at https://agent.tinyfish.ai/api-keys and set `TINYFISH_API_KEY`. TinyAgent steps are paid from the TinyFish wallet; new accounts start with $8.

### 4. Run and install

```bash
npm run dev
```

Open `<PUBLIC_URL>/oauth/authorize` in the browser where you're logged into Linear and approve. The app installs with `actor=app` and the scopes `read,write,app:assignable,app:mentionable`, and the token is saved to `TOKEN_STORE_PATH` (default `./data/tokens.json`). Tokens last 24 hours; the server refreshes them on its own.

### 5. Assign a bug

Create an issue, then assign it to TinyFish (it's set as the delegate, you stay the assignee), or write `@TinyFish` in a comment. Something like this parses cleanly:

```markdown
Customers say the sort dropdown on the product list does nothing.

**URL:** https://www.saucedemo.com

## Steps to reproduce
1. Log in with username `problem_user` and password `secret_sauce`
2. On the products page, open the sort dropdown
3. Choose "Price (low to high)"

**Expected:** products are sorted by price, cheapest first
**Actual:** the order doesn't change

Countries: US, DE
```

(saucedemo.com is Sauce Labs' public practice shop with deliberate bugs for `problem_user`, so it's a demo target, not a real outage.)

Recognized labels are case-insensitive and can be headings, bold or plain `Label:` lines: URL / Link, Steps to reproduce / Steps / Repro, Expected, Actual / Observed, Countries / Regions / Test from. If there's no URL anywhere, the agent asks for one.

## Environment

| Variable | Required | Notes |
|---|---|---|
| `PUBLIC_URL` | yes | Public HTTPS base URL, no trailing slash |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | yes | From the OAuth app |
| `LINEAR_WEBHOOK_SECRET` | yes | Webhook signing secret from the OAuth app |
| `TINYFISH_API_KEY` | yes | |
| `PORT` | no | Default 3000 |
| `TOKEN_STORE_PATH` | no | Default `./data/tokens.json` |
| `DEFAULT_COUNTRIES` | no | Default `US,DE` |
| `TINYFISH_CONCURRENCY` | no | Default 2 |

## Deploying to Railway

Create a service from the repo. Railway runs `npm run build` and `npm start` and sets `PORT`. Set the variables above, with `PUBLIC_URL` as the Railway domain, and update the callback and webhook URLs in the Linear app. Railway's disk is wiped on redeploy, so add a volume (say at `/data`) and set `TOKEN_STORE_PATH=/data/tokens.json`, otherwise you reinstall after every deploy. Runs take minutes, which is why this is a long-lived Node process and not a serverless function.

## Development

```bash
npm test        # vitest, everything external is mocked
npm run build   # tsc to dist/
```

Code layout:

- `src/server.ts`: HTTP routes (`/oauth/authorize`, `/oauth/callback`, `/webhook`)
- `src/signature.ts`: Linear webhook signature and timestamp check
- `src/oauth.ts`: install flow, token file, refresh
- `src/parse.ts`: issue text and `promptContext` to a bug report
- `src/agent.ts`: session flow, TinyFish events to Linear activities
- `src/repro.ts`: TinyFish goal, output schema, final report
- `src/tinyfish.ts`: TinyFish API client and SSE parser
- `src/linear.ts`: the few Linear calls the agent makes

## Limits and known gaps

- Cost is `num_of_steps x $0.016`, the pay-as-you-go TinyAgent price on https://www.tinyfish.ai/pricing. The SSE `COMPLETE` event has no step count, so the agent reads it from `GET /v1/runs/{id}` afterwards. Accounts on legacy credit plans or contract rates pay something else; the number in Linear would be wrong for them.
- TinyFish's API reference lists 7 proxy countries (US, GB, CA, DE, FR, JP, AU), while its FAQ says any ISO code works. The agent only accepts the 7 from the API reference.
- The parser is regex-based, no LLM. Issues written as free prose without a URL or labeled sections give TinyFish less to go on. The goal still includes the title and the whole steps list, and TinyFish handles loose instructions reasonably well, but labeled sections work better.
- `watch this daily` uses a Page Monitor, which compares the page's text between checks and judges changes against the bug. It does not replay the repro steps in a browser. Results land in the TinyFish dashboard; nothing is posted back to Linear yet, because that needs a public webhook endpoint with its own auth.
- Session state (the parsed bug, running runs) lives in memory. After a restart, a follow-up rebuilds the bug from the issue, but countries picked in an earlier follow-up are forgotten and a restart mid-run loses that run's report.
- One JSON file for tokens, one process. Fine for a few workspaces, not for a fleet.
- No screenshots in the report. TinyFish has per-step screenshots on `GET /v1/runs/{id}`, but those URLs need a TinyFish session to open, so they'd be dead links for most Linear users. The live browser link expires after 24 hours.
- Login-gated sites need credentials in the issue text, which then end up in TinyFish's run log. TinyFish Vault and browser profiles would fix that but aren't wired in.
- Linear's Agents API is a Developer Preview and the plan API a technology preview; field names may change.
