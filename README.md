# @TinyFish for Linear

Assign a bug in Linear to @TinyFish. It opens the page in real browsers from the countries you pick and posts back whether it reproduces, with steps and cost.

![Verdict in Linear](docs/verdict.png)

[Demo video](https://drive.google.com/file/d/1TV2kUZPhYPQ8cs_w4WyTPBjK-6gSWHm8/view?usp=sharing) · [Full uncut run](https://drive.google.com/file/d/1WFPtbhQCU5T0yjM2Kw1z9OMtLXwUb8r5/view?usp=sharing) · [Live instance](https://web-production-6584b901.up.railway.app) (installs only into my own workspace, locked with `ALLOWED_ORGANIZATION_IDS`)

Coding agents in Linear read the repo, so they know what the code is supposed to do. They can't see what a visitor in Sydney actually gets: geo rules, CDN and feature flags, third-party scripts, prod config. TinyFish checks that part on the live site, from the visitor's country.

## Why I picked Linear

Linear is where engineering work gets assigned, and agents are first-class there: you delegate an issue to an agent the same way you hand it to a teammate. Linear's [agent directory](https://linear.app/integrations/agents) has no TinyFish agent yet.

The job is one developers put off. A customer reports a bug, nobody on the team sees it, and the ticket sits as "can't reproduce". When the bug depends on region, locale or network, checking it by hand means VPNs and guesswork. Testifly, which is in the directory, runs E2E tests someone already wrote. TinyFish takes the bug report in plain English and checks it in a real browser from the countries you pick.

## Why it's good for TinyFish

- **Who installs it.** QA and support teams at products whose pages differ by country: regional pricing and availability, EU consent banners, localized checkout, embeddable widgets that customers put on their own sites. Their "can't reproduce" tickets are exactly the bugs TinyFish proxies can check.
- **Paid usage per ticket.** Every assignment is a TinyAgent run billed at $0.016 per step. The recorded Firefox Relay run took 7 steps across two countries: $0.11, 34 s.
- **One-off to recurring.** `watch this daily` turns a single check into a TinyFish Monitor, so a team that starts with one ticket keeps paying for the page they care about.
- **It spreads inside the team.** The verdict is a reply in the issue, so everyone who opens the ticket sees what TinyFish found, not only the person who installed it. New accounts start with $8 of credit, enough for dozens of checks before anyone pays.
- **Distribution.** Next step is a listing in Linear's agent directory, which puts TinyFish in front of teams browsing for agents. Linear says more than 40,000 companies pay for it ([Aug 2026](https://linear.app/now/sharing-growth-with-the-people-building-linear)).

## How it works

1. You assign an issue to TinyFish (or write `@TinyFish` in a comment). Linear sends a webhook.
2. The agent reads the URL, steps, expected and actual behavior, and countries from the issue. No countries means US and DE.
3. For each country it starts a TinyFish browser run with a proxy in that country. Live browser links show up in the issue while it works.
4. TinyFish follows the steps, reads the page without clicking buy, sign-up or waitlist buttons, and returns a verdict: reproduced, not reproduced, or by design (when the issue or the site itself says the behavior is intended there).
5. The agent posts one reply: a headline, a table per country with what TinyFish saw, steps, time and cost, and collapsible details.
6. Reply `rerun JP` to try other countries, `verify the fix` once a fix ships, or `watch this daily` to keep an eye on the page. See [docs/usage.md](docs/usage.md).

## Quick start

You need Node 22.12+ and a TinyFish API key from https://agent.tinyfish.ai/api-keys.

**Path 1: TinyFish only, no Linear (2 minutes).**

```bash
git clone https://github.com/andriidrok1/linear-tinyfish-agent && cd linear-tinyfish-agent
npm install
npm run smoke -- --input examples/firefox-relay-premium.json --dry-run   # prints the requests, calls nothing
echo "TINYFISH_API_KEY=..." > .env
npm run smoke -- --input examples/firefox-relay-premium.json             # live run, US + AU, about $0.11–0.13
```

The live run spends money from your TinyFish wallet right away. A `TINYFISH_API_KEY` exported in your shell is used even without `.env`. It prints every TinyFish event and the Markdown the agent would post to Linear.

**Path 2: the full Linear agent.**

1. Start a public HTTPS tunnel: `cloudflared tunnel --url http://localhost:3000` (or deploy to Railway).
2. `cp .env.example .env` and set `PUBLIC_URL` to the tunnel address.
3. Create a Linear OAuth app with webhooks and "Agent session events" on, using `<PUBLIC_URL>/oauth/callback` and `<PUBLIC_URL>/webhook`. Copy its client ID, client secret and webhook secret into `.env`, plus `TINYFISH_API_KEY`.
4. `npm run build && npm start`, then open `<PUBLIC_URL>/oauth/authorize` and approve.
5. Create an issue from [examples/firefox-relay-premium.md](examples/firefox-relay-premium.md) and assign it to TinyFish.

Every step in detail, the environment variables, Railway and troubleshooting: [docs/setup.md](docs/setup.md).

## What's next

- Bugs on customers' sites. A support ticket says "your widget is broken on my site" and links it: TinyFish opens the customer's page, which no coding agent can see, and reports what loads and what blocks it (consent banners, CSP, page builders).
- When the issue moves to Done, re-run the repro on the live site and reopen the issue if the bug is still there.
- A Monitor that opens a Linear issue on its own when the page changes. Today Monitor results stay in the TinyFish dashboard.
- Reproduce bugs behind a login with TinyFish Vault and browser profiles, so credentials never go into the issue text.

## More

- [docs/setup.md](docs/setup.md): setup step by step, environment, Railway, troubleshooting
- [docs/usage.md](docs/usage.md): thread commands, verifying a fix on prod, the smoke script
- [docs/internals.md](docs/internals.md): what happens on each webhook, issue format, tokens, development, limits and known gaps

```bash
npm test && npm run typecheck && npm run build
```
