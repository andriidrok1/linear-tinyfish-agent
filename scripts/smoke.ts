// Runs the real TinyFish repro path without Linear.
//
//   npm run smoke -- --input examples/firefox-relay-premium.json --dry-run
//   npm run smoke -- --issue examples/firefox-relay-premium.md
//   npm run smoke -- --url https://example.com --step "Open the page" --expected "..." --actual "..." --countries US,DE
//
// Live runs cost money (TinyAgent steps from the TinyFish wallet). --dry-run prints the request bodies and exits.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseBugReport, parseCountries, SUPPORTED_COUNTRIES, type BugReport } from "../src/parse.js";
import { formatAllFailed, formatReport, verdictLabel } from "../src/report.js";
import { buildRunRequest, PRICE_PER_STEP_USD } from "../src/repro.js";
import { runCountry, type CountryRun } from "../src/run.js";
import { Semaphore, TINYFISH_BASE, TinyFishClient, type TinyFishEvent } from "../src/tinyfish.js";
import { logError } from "../src/text.js";

const USAGE = `Usage: npm run smoke -- [source] [options]

Source (pick one):
  --input <file.json>   {title, url, steps[], expected, actual, countries[]} or {title, description}
  --issue <file.md>     "# Title" on the first line, the issue description below it
  --url <url>           build the bug from flags: --title, --step (repeatable), --expected, --actual

Options:
  --countries <list>    e.g. US,AU (overrides the source). Supported: ${SUPPORTED_COUNTRIES.join(" ")}
  --concurrency <n>     runs open at once (default TINYFISH_CONCURRENCY or 2)
  --out <dir>           where the JSON goes (default ./smoke-out)
  --dry-run             print the request bodies and exit without calling TinyFish
  -h, --help`;

const { values: args } = parseArgs({
  options: {
    input: { type: "string" },
    issue: { type: "string" },
    url: { type: "string" },
    title: { type: "string" },
    step: { type: "string", multiple: true },
    expected: { type: "string" },
    actual: { type: "string" },
    countries: { type: "string" },
    concurrency: { type: "string" },
    out: { type: "string", default: "smoke-out" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

if (existsSync(".env")) process.loadEnvFile(".env");

function die(msg: string): never {
  console.error(`${msg}\n\n${USAGE}`);
  process.exit(2);
}

function loadBug(): BugReport {
  if ([args.input, args.issue, args.url].filter(Boolean).length !== 1) die("Give exactly one of --input, --issue, --url.");

  if (args.issue) {
    const [first, ...rest] = readFileSync(args.issue, "utf8").split(/\r?\n/);
    return parseBugReport(first.replace(/^#\s*/, ""), rest.join("\n"));
  }

  if (args.input) {
    const j = JSON.parse(readFileSync(args.input, "utf8"));
    if (typeof j.description === "string") return parseBugReport(j.title ?? "", j.description);
    return {
      title: String(j.title ?? ""),
      url: j.url,
      steps: Array.isArray(j.steps) ? j.steps.map(String) : [],
      expected: j.expected,
      actual: j.actual,
      countries: parseCountries((j.countries ?? []).join(",")),
      ...(j.verifyFix === true ? { verifyFix: true, fixedIn: typeof j.fixedIn === "string" ? j.fixedIn : undefined } : {}),
    };
  }

  return {
    title: args.title ?? "",
    url: args.url,
    steps: args.step ?? [],
    expected: args.expected,
    actual: args.actual,
    countries: [],
  };
}

const bug = loadBug();
if (!bug.url) die("The bug report has no URL.");

const countryArg = args.countries ?? "";
const fromArgs = parseCountries(countryArg.toUpperCase());
if (countryArg && !fromArgs.length) die(`No supported country in --countries ${countryArg}.`);
const fallback = parseCountries(process.env.DEFAULT_COUNTRIES ?? "US,DE");
const countries = fromArgs.length ? fromArgs : bug.countries.length ? bug.countries : fallback.length ? fallback : ["US", "DE"];
const concurrencyText = String(args.concurrency ?? process.env.TINYFISH_CONCURRENCY ?? 2).trim();
if (!/^[1-9]\d*$/.test(concurrencyText)) die(`--concurrency / TINYFISH_CONCURRENCY must be a whole number above 0, got "${concurrencyText}".`);
const concurrency = Number(concurrencyText);

console.log(`Bug: ${bug.title}`);
console.log(`URL: ${bug.url}`);
console.log(`Steps parsed: ${bug.steps.length}. Countries: ${countries.join(", ")}. Concurrency: ${concurrency}.\n`);

if (args["dry-run"]) {
  for (const country of countries) {
    console.log(`POST ${process.env.TINYFISH_BASE_URL || TINYFISH_BASE}/v1/automation/run-sse  (${country})`);
    console.log(JSON.stringify(buildRunRequest(bug, country), null, 2));
    console.log();
  }
  console.log("Dry run: nothing was sent to TinyFish.");
  process.exit(0);
}

const apiKey = process.env.TINYFISH_API_KEY?.trim();
if (!apiKey) die("TINYFISH_API_KEY is not set (put it in .env).");

const base = process.env.TINYFISH_BASE_URL?.replace(/\/+$/, "") || TINYFISH_BASE;
const tinyfish = new TinyFishClient(apiKey, fetch, base);
const semaphore = new Semaphore(concurrency);
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;

function printEvent(country: string, ev: TinyFishEvent) {
  const e = ev as Record<string, unknown>;
  const detail =
    ev.type === "STARTED" ? `run_id=${e.run_id}`
    : ev.type === "STREAMING_URL" ? String(e.streaming_url)
    : ev.type === "PROGRESS" ? String(e.purpose ?? "")
    : ev.type === "COMPLETE" ? `status=${e.status}${e.error ? ` error=${e.error}` : ""}`
    : ev.type === "HEARTBEAT" ? ""
    : JSON.stringify(ev);
  console.log(`${stamp()} [${country}] ${ev.type.padEnd(13)} ${detail}`.trimEnd());
}

// Ctrl-C cancels the TinyFish runs so they stop spending steps.
const runIds = new Set<string>();
const aborts: AbortController[] = [];
let interrupted = false;
process.on("SIGINT", async () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  console.error(`\nCancelling ${runIds.size} TinyFish run(s)... (Ctrl-C again to quit now)`);
  await Promise.all([...runIds].map((id) => tinyfish.cancelRun(id).catch((e) => console.error(`cancel ${id}: ${e.message}`))));
  aborts.forEach((a) => a.abort());
});

const events: Record<string, TinyFishEvent[]> = {};
const runs: CountryRun[] = await Promise.all(
  countries.map((country) =>
    semaphore.run(async () => {
      const abort = new AbortController();
      aborts.push(abort);
      events[country] = [];
      if (interrupted) return { request: buildRunRequest(bug, country), outcome: { country, ok: false, error: "stopped by user" } };
      return runCountry(tinyfish, bug, country, {
        signal: abort.signal,
        onRunId: (id) => runIds.add(id),
        onEvent: (ev) => {
          events[country].push(ev);
          printEvent(country, ev);
        },
        log: logError,
      });
    }),
  ),
);

const wallMs = Date.now() - t0;
const outcomes = runs.map((r) => r.outcome);
const allFailed = outcomes.every((o) => !o.ok);
const body = allFailed ? formatAllFailed(outcomes) : formatReport(outcomes, { wallMs, verifyFix: bug.verifyFix });

console.log(`\n===== Linear ${allFailed ? "error" : "response"} activity =====\n`);
console.log(body);
console.log("\n=====\n");

const costOf = (steps: number | null | undefined) => (typeof steps === "number" ? +(steps * PRICE_PER_STEP_USD).toFixed(4) : null);
const known = outcomes.filter((o) => typeof o.steps === "number");
const totalSteps = known.reduce((n, o) => n + (o.steps as number), 0);

const record = {
  started_at: new Date(t0).toISOString(),
  bug,
  countries,
  concurrency,
  wall_ms: wallMs,
  price_per_step_usd: PRICE_PER_STEP_USD,
  runs: runs.map((r) => ({
    country: r.outcome.country,
    run_id: r.outcome.runId ?? null,
    verdict: verdictLabel(r.outcome, bug.verifyFix),
    error: r.outcome.error ?? null,
    num_of_steps: r.run?.num_of_steps ?? null,
    cost_usd: costOf(r.run?.num_of_steps),
    duration_ms: r.outcome.durationMs ?? null,
    request: r.request,
    complete: r.complete ?? null,
    get_run: r.run ?? null,
    events: events[r.outcome.country] ?? [],
  })),
  total_steps: known.length ? totalSteps : null,
  total_cost_usd: known.length ? costOf(totalSteps) : null,
  linear_activity: { type: allFailed ? "error" : "response", body },
};

mkdirSync(args.out!, { recursive: true });
const slug = (bug.title || bug.url).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "run";
const file = join(args.out!, `${new Date(t0).toISOString().replace(/[:.]/g, "-")}-${slug}.json`);
writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
console.log(`Saved ${file}`);
for (const r of record.runs) console.log(`  ${r.country}: ${r.verdict}, ${r.num_of_steps ?? "?"} steps, ${r.cost_usd === null ? "cost n/a" : `$${r.cost_usd}`}`);
if (record.total_cost_usd !== null) console.log(`  Total: ${record.total_steps} steps, $${record.total_cost_usd}`);

process.exit(allFailed ? 1 : 0);
