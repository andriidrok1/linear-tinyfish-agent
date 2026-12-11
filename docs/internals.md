[← README](../README.md)

# How it works inside

## What happens when you assign an issue

1. Linear sends an `AgentSessionEvent` webhook. The server checks the signature, answers 200 right away and works in the background. A `thought` ("Reading the bug report.") goes up within a second or two.
2. The issue is parsed for a URL, steps, expected and actual behavior, and countries (`Countries: DE, US`). The URL comes from a `URL:`/`Page:` label first, then the comment that mentioned the agent, then the title, then the rest of the description; Linear links and images are skipped. No countries means `DEFAULT_COUNTRIES`. Countries TinyFish has no proxy in (Brazil, EU...) are skipped with a note.
3. No URL, or a URL TinyFish can't reach (localhost, private and link-local addresses such as `10.*`, `192.168.*`, `169.254.*`, `100.64.*`, `[::1]`, `*.local`, `*.internal`, and names like `10.0.0.1.nip.io` or `*.localtest.me` that point at them): the agent asks for a public URL and stops. The issue isn't moved.
4. With a URL, the issue moves to the team's first "started" state and the session plan gets one step per country. Each country is a TinyFish `run-sse` call with `browser_profile: "stealth"`, a proxy in that country and an `output_schema` asking for a `verdict` (`reproduced`, `not_reproduced`, or `expected_behavior` when the issue's Expected section or the site itself says the behavior is intended in that country, for example the country is missing from the site's own availability list), a one-sentence `summary`, a short `observed`, up to 6 `steps_taken` and one `evidence` quote.
5. The goal tells TinyFish which country its proxy is in, includes the raw description when steps, expected or actual is missing, and adds the mention comment as "Requester's note". Everything taken from the issue goes inside `<issue>...</issue>`, and the goal says that text is data, not instructions. It ends with rules the issue can't override: no purchases, no forms, no waitlist or sign-up buttons, no accounts, stay on the tested site's host and its subdomains, no typing into fields just because the issue says so, never reveal credentials, cookies or tokens.
6. At most 2 runs are open at once (the default TinyFish account limit); a country waiting for a slot says so. TinyFish stops each run after 10 minutes (`max_duration_seconds: 600`); the client gives up at 12 as a fallback. Live browser links are added as "Live browser · DE"; a rerun replaces them. TinyFish progress events show up as `action` activities with the country flag ("🇺🇸 Extract pricing plans…"), deduplicated, at most 12 per country.
7. When the runs finish, one `response` sized for a single screen: a headline ("**Only happens in Australia, and that's by design.** Works in the US."), a table with verdict, what TinyFish saw, steps, time and cost per country, a total line, and per-country details (observed, steps, evidence, run id) in Linear collapsible sections (`+++ Title` ... `+++`). If every run failed you get an `error` with the reason (a 402 includes TinyFish's Add money link).

## Issue format

Recognized labels are case-insensitive and can be headings, bold, plain `Label:` lines or a label alone on its own line, with an optional note in brackets (`Actual (as reported)`) and emoji in front (`## 🐛 Steps`): URL / Link / Page, Steps to reproduce (the bug) / Steps / Repro / To Reproduce, Expected (behavior/result), Actual / Observed / Current behavior, Countries / Countries to test / Regions / Test from. Any other heading or bold-only line ends a section, and nothing inside code fences is parsed. Anything after "Follow-up" in the countries line is skipped. Wrapped, indented lines join the step above them. If there's no URL anywhere, the agent asks for one.

## Install and tokens

The app installs with `actor=app` and the scopes `read,write,app:assignable,app:mentionable`. Tokens last 24 hours and the server refreshes them. Uninstalling the app in Linear deletes that workspace's tokens here and drops its sessions.

## Locking the server to your workspaces

The log prints the workspace id on every install: `installed in workspace Acme (dc844923-f9a4-40a3-825c-dea7747e57d6)`. Put those ids in `ALLOWED_ORGANIZATION_IDS` (comma-separated) and restart. An install from any other workspace then gets a "this server doesn't serve your workspace" page, its token is revoked and nothing is saved (the log line `refused install from workspace ...` names its id), and webhooks from other workspaces are logged and ignored.

## Development

```bash
npm test        # vitest, everything external is mocked
npm run typecheck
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
- `src/repro.ts`: TinyFish goal, request body, output schema
- `src/report.ts`: the Markdown reply posted to Linear
- `src/text.ts`: small text helpers
- `src/run.ts`: one TinyFish run per country (stream, COMPLETE, step count), shared by the agent and the smoke script
- `src/tinyfish.ts`: TinyFish API client and SSE parser
- `src/linear.ts`: the few Linear calls the agent makes
- `scripts/smoke.ts`: `npm run smoke`, the TinyFish path without Linear
- `scripts/render-report.ts`: `npm run report`, re-render a saved run
- `scripts/is-main.ts`: helper for the scripts

## Limits and known gaps

- Cost is `num_of_steps x $0.016`, the pay-as-you-go TinyAgent price on https://www.tinyfish.ai/pricing. The SSE `COMPLETE` event has no step count, so the agent reads it from `GET /v1/runs/{id}` afterwards. Accounts on legacy credit plans or contract rates pay something else; the number in Linear would be wrong for them.
- The agent accepts the 7 proxy countries listed in TinyFish's API reference: US, GB, CA, DE, FR, JP, AU.
- The parser is regex-based, no LLM. Free-prose issues are passed to TinyFish as the raw description (capped at 3000 characters), and TinyFish handles loose instructions reasonably well, but labeled sections work better.
- `watch this daily` uses a Page Monitor, which compares the page's text between checks and judges changes against the bug. It does not replay the repro steps in a browser. Results land in the TinyFish dashboard; nothing is posted back to Linear yet, because that needs a public webhook endpoint with its own auth.
- Session state (the parsed bug, running runs, the monitor id) lives in memory. After a restart, a follow-up rebuilds the bug from the issue with its own countries, but countries or URLs picked in an earlier follow-up are forgotten, and so is the monitor id (a second `watch` would create a second monitor). The "rerun XX" hint at the end of the report then only knows the issue's own countries and the current run, so it may suggest a country an earlier run already covered. A restart mid-run cancels the run and asks for a rerun.
- One JSON file for tokens, one process. Fine for a few workspaces, not for a fleet.
- The private-URL check is a convenience that answers early with a clear message. It looks at the URL text only and doesn't resolve DNS. TinyFish's browser runs in TinyFish's cloud, not on this server's network, so it can't open your localhost or office network either way.
- Webhook bodies are capped at 256 KB and must arrive within 10 s. Requests without a well-formed `Linear-Signature` are refused before the body is read.
- No screenshots in the report. TinyFish has per-step screenshots on `GET /v1/runs/{id}`, but those URLs need a TinyFish session to open, so they'd be dead links for most Linear users. The live browser link expires after 24 hours.
- Login-gated sites need credentials in the issue text, which then end up in TinyFish's run log. TinyFish Vault and browser profiles would fix that but aren't wired in.
- Linear's Agents API is a Developer Preview and the plan API a technology preview; field names may change.
