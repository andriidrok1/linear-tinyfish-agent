[← README](../README.md)

# Using it

## Commands in the thread

Paid work starts only when a reply begins with a command. Anything else ("thanks", "fixed in #123") gets the command list and no run.

- `rerun [countries] [url]` (or `retry`): runs again. `rerun JP GB`, `rerun in Japan and UK`, `rerun https://staging.example.com` (tests that URL from now on). `run`, `try` and `check` count only when nothing but countries, a URL and words like "again", "it", "from", "please" follow: `run it again from JP` starts a run, "check back tomorrow?" doesn't.
- `verify` (`verify the fix`, `verify the fix in AU`): runs again in verify-fix mode, see [Verify a fix on prod](#verify-a-fix-on-prod).
- When the agent asked for a URL, a reply that is just the link (optionally with countries, `https://example.com/checkout DE US`) starts the run.
- `watch this daily` (or anything starting with `watch`/`monitor`): creates a TinyFish Page Monitor on the URL, checked at 09:00 UTC, and replies with its id. Delete it in the TinyFish dashboard (https://agent.tinyfish.ai/monitor) to stop it.
- To stop a run, press the ■ stop button in the agent panel. The agent cancels the TinyFish runs and replies "Stopped. Cancelled 1 TinyFish run(s)." Typing `stop` or `cancel` also works in principle, but Linear holds messages typed into the agent thread until the run ends, so a typed `stop` usually arrives too late ("Stopped. Nothing was running.").

## Verify a fix on prod

When a fix has shipped, the same agent can check that it is actually live, from several countries if you want. It runs the steps from the issue exactly like a repro, but reports the result the other way round.

Verify mode turns on when either is true:

- the comment that mentions the agent (or the issue title) says "verify" and, within a few words, "fix", "fixed", "prod", "production" or "live": `@TinyFish verify the fix`, `@TinyFish verify on prod from AU`;
- the issue has a `Fixed in` section (also `Fix`, `Fix PR`, `Fixed by`, `Resolved in`, `Resolved by`) or a GitHub/GitLab PR link, and the word "verify" appears anywhere in the title, description or mention.

Otherwise it is a normal repro. In a thread, a reply starting with `verify` (`verify the fix in AU`) runs in verify mode, and later `rerun`s stay in it. The issue's state doesn't matter, and a PR link is never taken as the page to test. See [examples/verify-fix.md](../examples/verify-fix.md) for an issue that triggers it.

The plan says "Verify fix in US", and the verdict reads ✅ Fix is live (TinyFish didn't see the reported behavior), ❌ Still broken (it did) or ℹ️ By design (as in a repro). The headline sums it up: "**Fix is live in the US and Australia.**" or "**Still broken in Australia.** Fix is live in the US." The table, Total line, per-country details and reply hint are the same as for a repro.

## Smoke test without Linear

`npm run smoke` sends a bug straight to TinyFish through the same code the agent uses (goal, `output_schema`, proxy, concurrency limit), prints every SSE event, then prints the Markdown the agent would post to Linear. The raw `COMPLETE` payload, the `GET /v1/runs/{id}` body, step counts and cost go to a JSON file in `./smoke-out/` (gitignored). It reads `TINYFISH_API_KEY` from `.env`; a key already exported in your shell takes precedence. Without `--dry-run` it spends real money from your TinyFish wallet right away.

```bash
# print the request bodies, call nothing
npm run smoke -- --input examples/firefox-relay-premium.json --dry-run

# live run, US and AU (roughly $0.05–0.08 per country at $0.016 per step; the recorded US + AU run was $0.11–0.13)
npm run smoke -- --input examples/firefox-relay-premium.json

# parse a Markdown issue the way the agent does, or build one from flags
npm run smoke -- --issue examples/firefox-relay-premium.md --countries DE
npm run smoke -- --url https://example.com --step "Open the page" --expected "..." --actual "..." --countries US,JP
```

Ctrl-C cancels the open TinyFish runs. `--concurrency` overrides `TINYFISH_CONCURRENCY`. `npm run report -- smoke-out/<file>.json` re-renders a saved run without calling TinyFish.
