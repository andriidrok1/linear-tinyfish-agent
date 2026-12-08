import type { BugReport } from "./parse.js";
import type { RunRequest } from "./tinyfish.js";

/** TinyAgent list price per step, https://www.tinyfish.ai/pricing (pay-as-you-go). */
export const PRICE_PER_STEP_USD = 0.016;

/**
 * What TinyFish can answer. "unclear" is ours: it marks an old or malformed result
 * whose verdict we couldn't trust, so it is not in the schema.
 */
export const VERDICTS = ["reproduced", "not_reproduced", "expected_behavior"] as const;
export type Verdict = (typeof VERDICTS)[number] | "unclear";

export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...VERDICTS] },
    summary: { type: "string" },
    observed: { type: "string" },
    steps_taken: { type: "array", items: { type: "string" }, maxItems: 6 },
    evidence: { type: "string" },
  },
  required: ["verdict", "summary", "observed", "steps_taken", "evidence"],
};

export interface ReproResult {
  verdict: Verdict;
  summary: string;
  observed: string;
  steps_taken: string[];
  evidence: string;
}

export const COUNTRY_NAMES: Record<string, string> = {
  US: "the US",
  GB: "the UK",
  CA: "Canada",
  DE: "Germany",
  FR: "France",
  JP: "Japan",
  AU: "Australia",
};

export const countryName = (code: string) => COUNTRY_NAMES[code] ?? code;

/** Multi-line text goes under its label, one-liners stay on the label's line. */
const block = (text: string) => (text.includes("\n") ? `\n${text}` : ` ${text}`);

export function buildGoal(bug: BugReport, country?: string): string {
  const steps = bug.steps.length
    ? bug.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")
    : "No explicit steps were given. Use the title and the reported behavior to find the affected flow.";
  const where = country ? countryName(country) : "the proxy's country";
  return [
    "You are a QA engineer trying to reproduce a bug report on a live website.",
    country ? `You are browsing through a proxy in ${where} (${country}). Judge everything for ${where}.` : "",
    `Bug: ${bug.title}`,
    `Steps to reproduce:\n${steps}`,
    `Expected behavior:${block(bug.expected ?? "not stated")}`,
    `Reported actual behavior:${block(bug.actual ?? "not stated, infer it from the title")}`,
    "Follow the steps the way a normal visitor would. Do not pay for anything, do not submit real personal data, and do not create accounts unless a step says to.",
    'Do not click purchase, subscribe or waitlist buttons (such as "Get", "Buy", "Subscribe" or "Join the waitlist") and do not fill in or submit any form, unless a step explicitly tells you to. Read the labels instead.',
    "Stop as soon as you can tell whether the reported behavior happens.",
    [
      "Set verdict to exactly one of:",
      `- "reproduced": you saw the reported actual behavior yourself, and the expected behavior above does not allow it for ${where}.`,
      `- "not_reproduced": the site behaved correctly for ${where}; the reported behavior did not happen.`,
      `- "expected_behavior": you saw the reported behavior, but the expected behavior above says it is how the site is meant to work in ${where} (by design).`,
    ].join("\n"),
    "summary: one plain sentence under 25 words saying what you saw, e.g. \"Prices shown for all three plans, buttons say Get Started.\"",
    "observed: at most 2 sentences, with exact error or button text. steps_taken: at most 6 short items. evidence: one short quote of on-page text, or the URL.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The body of POST /v1/automation/run-sse for one country. */
export function buildRunRequest(bug: BugReport, country: string): RunRequest {
  if (!bug.url) throw new Error("bug report has no URL");
  return {
    url: bug.url,
    goal: buildGoal(bug, country),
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

const SAYS_NOT_REPRODUCED = /(?:\bnot|n't|\bnever|\bunable to|\bfailed to)\s+(?:be\s+|been\s+)?reproduc/i;
const SAYS_REPRODUCED = /\breproduc(ed|ible|es)\b/i;
/** "matching the Australia expected behavior", "as expected", "by design": the old boolean may mean "site behaved per spec". */
const SAYS_EXPECTED = /\b(match(es|ing)?|consistent with|in line with)\s+(the\s+)?([\w-]+\s+){0,2}expected\b|\bas expected\b|\bby design\b|\bas intended\b/i;

/** "Reproduced", "not reproduced", "expected by design" and friends, from free text. */
function normalizeVerdict(v: unknown): Verdict | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((VERDICTS as readonly string[]).includes(s) || s === "unclear") return s as Verdict;
  if (/^(not|no|cannot|could_?not|un)_?reproduc/.test(s) || s === "works") return "not_reproduced";
  // "unexpected", "not expected behavior", "non_expected": the opposite of by design, so no guess.
  if (/(un|not_|non_?)(expected|intended)/.test(s)) return undefined;
  if (/expected|by_design|intended/.test(s)) return "expected_behavior";
  if (/^reproduc/.test(s) || s === "bug") return "reproduced";
  return undefined;
}

/**
 * The old schema had `reproduced: boolean`, which TinyFish read both as "the bug happened"
 * and as "the site behaved as expected". Trust it only when the text doesn't argue with it.
 */
function legacyVerdict(reproduced: boolean, text: string): Verdict {
  if (reproduced && (SAYS_NOT_REPRODUCED.test(text) || SAYS_EXPECTED.test(text))) return "unclear";
  if (!reproduced && SAYS_REPRODUCED.test(text.replace(new RegExp(SAYS_NOT_REPRODUCED, "gi"), ""))) return "unclear";
  return reproduced ? "reproduced" : "not_reproduced";
}

/** The first `count` sentences of `text`, cut to `maxWords` words in total. */
export function firstSentences(text: string, count = 1, maxWords = 25): string {
  const sentence = text.trim().split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).slice(0, count).join(" ");
  const words = sentence.split(/\s+/).filter(Boolean);
  return words.length > maxWords ? `${words.slice(0, maxWords).join(" ").replace(/[,;:.]$/, "")}…` : sentence;
}

export const firstSentence = (text: string, maxWords = 25) => firstSentences(text, 1, maxWords);

/** A steps_taken item as text: strings as is, objects by their first string field, null dropped. */
function stepText(item: unknown): string {
  if (typeof item === "string") return item.trim();
  if (item === null || item === undefined) return "";
  if (typeof item === "object") {
    const text = Object.values(item).find((v): v is string => typeof v === "string" && v.trim() !== "");
    return text?.trim() ?? JSON.stringify(item);
  }
  return String(item);
}

/** Accepts whatever TinyFish put in `result` and returns it if it can be read as a verdict. */
export function asReproResult(result: unknown): ReproResult | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const r = result as Record<string, unknown>;
  const observed = typeof r.observed === "string" ? r.observed.trim() : "";
  const summary = typeof r.summary === "string" ? r.summary.trim() : "";
  const evidence = typeof r.evidence === "string" ? r.evidence.trim() : "";

  let verdict = normalizeVerdict(r.verdict);
  if (!verdict && typeof r.reproduced === "boolean") verdict = legacyVerdict(r.reproduced, `${summary} ${observed}`);
  if (!verdict) {
    // Some text but no usable verdict: show what TinyFish said, don't invent a verdict.
    if (!observed && !summary) return undefined;
    verdict = "unclear";
  }

  return {
    verdict,
    summary: summary || firstSentence(observed, 18),
    observed,
    steps_taken: Array.isArray(r.steps_taken) ? r.steps_taken.map(stepText).filter(Boolean) : [],
    evidence,
  };
}
