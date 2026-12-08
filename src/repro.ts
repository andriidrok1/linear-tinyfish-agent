import type { BugReport } from "./parse.js";
import type { RunRequest } from "./tinyfish.js";

/** TinyAgent list price per step, https://www.tinyfish.ai/pricing (pay-as-you-go). */
export const PRICE_PER_STEP_USD = 0.016;

export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    reproduced: { type: "boolean" },
    observed: { type: "string" },
    expected: { type: "string" },
    steps_taken: { type: "array", items: { type: "string" } },
    evidence: { type: "string" },
  },
  required: ["reproduced", "observed", "expected", "steps_taken", "evidence"],
};

export interface ReproResult {
  reproduced: boolean;
  observed: string;
  expected: string;
  steps_taken: string[];
  evidence: string;
}

/** Multi-line text goes under its label, one-liners stay on the label's line. */
const block = (text: string) => (text.includes("\n") ? `\n${text}` : ` ${text}`);

export function buildGoal(bug: BugReport): string {
  const steps = bug.steps.length
    ? bug.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")
    : "No explicit steps were given. Use the title and the reported behavior to find the affected flow.";
  return [
    "You are a QA engineer trying to reproduce a bug report on a live website.",
    `Bug: ${bug.title}`,
    `Steps to reproduce:\n${steps}`,
    `Expected behavior:${block(bug.expected ?? "not stated")}`,
    `Reported actual behavior:${block(bug.actual ?? "not stated, infer it from the title")}`,
    "Follow the steps the way a normal visitor would. Do not pay for anything, do not submit real personal data, and do not create accounts unless a step says to.",
    'Do not click purchase, subscribe or waitlist buttons (such as "Get", "Buy", "Subscribe" or "Join the waitlist") and do not fill in or submit any form, unless a step explicitly tells you to. Read the labels instead.',
    "Stop as soon as you can tell whether the reported behavior happens.",
    "Set reproduced to true only if you saw the reported actual behavior yourself.",
    "In observed, describe what you actually saw, including exact error text. In evidence, quote on-page text or the URL that proves it.",
  ].join("\n\n");
}

/** The body of POST /v1/automation/run-sse for one country. */
export function buildRunRequest(bug: BugReport, country: string): RunRequest {
  if (!bug.url) throw new Error("bug report has no URL");
  return {
    url: bug.url,
    goal: buildGoal(bug),
    browser_profile: "stealth",
    proxy_config: { enabled: true, country_code: country },
    output_schema: OUTPUT_SCHEMA,
    agent_config: { max_duration_seconds: 600 },
  };
}

export interface CountryOutcome {
  country: string;
  runId?: string;
  ok: boolean;
  result?: ReproResult;
  error?: string;
  steps?: number | null;
  durationMs?: number;
}

const fmtDuration = (ms?: number) =>
  ms === undefined ? "?" : ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${Math.round(ms / 1000)}s`;

const fmtCost = (steps?: number | null) =>
  typeof steps === "number" ? `$${(steps * PRICE_PER_STEP_USD).toFixed(2)}` : "n/a";

export function verdictLabel(o: CountryOutcome): string {
  if (!o.ok || !o.result) return "Run failed";
  return o.result.reproduced ? "Reproduced" : "Not reproduced";
}

/** The `error` activity body when no country finished. */
export function formatAllFailed(outcomes: CountryOutcome[]): string {
  return `TinyFish couldn't finish any run.\n\n${outcomes.map((o) => `- ${o.country}: ${o.error}`).join("\n")}\n\nReply "rerun" to try again.`;
}

/** The final `response` activity body. */
export function formatReport(bug: BugReport, outcomes: CountryOutcome[]): string {
  const headline = outcomes.map((o) => `${verdictLabel(o)} in ${o.country}`).join(". ");
  const rows = outcomes.map(
    (o) => `| ${o.country} | ${verdictLabel(o)} | ${o.steps ?? "?"} | ${fmtDuration(o.durationMs)} | ${fmtCost(o.steps)} |`,
  );
  const known = outcomes.filter((o) => typeof o.steps === "number");
  const totalSteps = known.reduce((n, o) => n + (o.steps as number), 0);

  const details = outcomes.map((o) => {
    if (!o.ok || !o.result) return `### ${o.country}\nThe run failed: ${o.error ?? "no result returned"}`;
    const r = o.result;
    const steps = r.steps_taken.length ? r.steps_taken.map((s, i) => `${i + 1}. ${s}`).join("\n") : "_TinyFish listed no steps._";
    return [
      `### ${o.country}: ${verdictLabel(o)}`,
      `**Observed:** ${r.observed}`,
      `**Expected:** ${r.expected}`,
      r.evidence ? `**Evidence:** ${r.evidence}` : "",
      `**Steps TinyFish took:**\n${steps}`,
      o.runId ? `<sub>TinyFish run ${o.runId}</sub>` : "",
    ].filter(Boolean).join("\n\n");
  });

  return [
    `**${headline}.**`,
    bug.url ? `Target: ${bug.url}` : "",
    "| Country | Verdict | Steps | Time | Cost |\n|---|---|---|---|---|\n" + rows.join("\n"),
    known.length
      ? `Total: ${totalSteps} steps x $${PRICE_PER_STEP_USD} = ${fmtCost(totalSteps)} at TinyAgent list price.`
      : "",
    ...details,
    'Reply "rerun" (optionally with countries, e.g. "rerun JP GB") or "watch this daily".',
  ].filter(Boolean).join("\n\n");
}

/** Accepts whatever TinyFish put in `result` and returns it only if it matches our schema. */
export function asReproResult(result: unknown): ReproResult | undefined {
  const r = result as Partial<ReproResult> | null | undefined;
  if (!r || typeof r.reproduced !== "boolean") return undefined;
  return {
    reproduced: r.reproduced,
    observed: String(r.observed ?? ""),
    expected: String(r.expected ?? ""),
    steps_taken: Array.isArray(r.steps_taken) ? r.steps_taken.map(String) : [],
    evidence: String(r.evidence ?? ""),
  };
}
