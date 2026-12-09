// Turns per-country outcomes into the Linear `response` body. Used by the agent and by scripts/smoke.ts.
//
// Shape (fits one screen in a Linear thread):
//   **Only happens in Australia, and that's by design.** Works in the US.
//   | Country | Verdict | What TinyFish saw | Steps | Time | Cost |
//   Total: 12 steps · $0.19 · 1m 22s
//   +++ collapsible details per country +++
//   Reply "rerun DE" or "watch this daily".
//
// In verify-fix mode the same shape says "✅ Fix is live" / "❌ Still broken" instead of
// "✅ Works" / "🐛 Reproduced": **Still broken in Australia.** Fix is live in the US.

import { SUPPORTED_COUNTRIES } from "./parse.js";
import { codePoints, cpLength, plainText } from "./text.js";
import { countryName, firstSentence, firstSentences, PRICE_PER_STEP_USD, type CountryOutcome, type Verdict } from "./repro.js";

type Status = Verdict | "failed";

const BADGE: Record<Status, string> = {
  reproduced: "🐛 Reproduced",
  not_reproduced: "✅ Works",
  expected_behavior: "ℹ️ By design",
  unclear: "❓ Unclear",
  failed: "⚠️ Run failed",
};

/** Verify-fix mode: the run checked that a fix is live, so "not reproduced" is the good news. */
const VERIFY_BADGE: Record<Status, string> = {
  ...BADGE,
  reproduced: "❌ Still broken",
  not_reproduced: "✅ Fix is live",
};

const LABEL: Record<Status, string> = {
  reproduced: "Reproduced",
  not_reproduced: "Not reproduced",
  expected_behavior: "Expected behavior",
  unclear: "Unclear",
  failed: "Run failed",
};

export const statusOf = (o: CountryOutcome): Status => (o.ok && o.result ? o.result.verdict : "failed");

/** The badge the report's table shows ("🐛 Reproduced", "✅ Fix is live"), for the live page. */
export const verdictBadge = (o: CountryOutcome, verifyFix = false) => (verifyFix ? VERIFY_BADGE : BADGE)[statusOf(o)];

/** Plain-text verdict, for logs and the smoke JSON. */
export const verdictLabel = (o: CountryOutcome, verifyFix = false) =>
  verifyFix ? VERIFY_BADGE[statusOf(o)].replace(/^\S+\s/, "") : LABEL[statusOf(o)];

/** "US" -> 🇺🇸, from the two regional indicator letters. */
export function flag(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** "the US", "the US and Australia", "the US, Germany and Japan". */
function names(codes: string[]): string {
  const n = codes.map(countryName);
  return n.length <= 1 ? (n[0] ?? "") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One line that answers "is this a bug, and where?" before anyone reads the table. */
export function headline(outcomes: CountryOutcome[], verifyFix = false): string {
  if (verifyFix) return verifyHeadline(outcomes);
  const by = (s: Status) => outcomes.filter((o) => statusOf(o) === s).map((o) => o.country);
  const R = by("reproduced");
  const N = by("not_reproduced");
  const E = by("expected_behavior");
  const U = by("unclear");
  const F = by("failed");
  const used = new Set<Status>();

  let lead: string;
  if (R.length) {
    used.add("reproduced");
    if (R.length === outcomes.length) lead = R.length > 1 ? `Reproduced in every country tested (${R.join(", ")})` : `Reproduced in ${names(R)}`;
    else if (N.length && !E.length && !U.length && !F.length) lead = `Only happens in ${names(R)}`;
    else lead = `Reproduced in ${names(R)}`;
  } else if (E.length) {
    used.add("expected_behavior");
    const only = N.length && !U.length && !F.length;
    lead = only ? `Only happens in ${names(E)}, and that's by design` : `Happens in ${names(E)}, but that's by design`;
  } else if (N.length && !U.length && !F.length) {
    lead = "Couldn't reproduce it"; // the tail says where it works
  } else if (N.length) {
    used.add("not_reproduced");
    lead = `Not reproduced in ${names(N)}`;
  } else if (!F.length) {
    return "**No clear verdict from TinyFish.** Open the details below, or reply \"rerun\".";
  } else {
    lead = "No clear verdict";
  }

  const tail: string[] = [];
  if (!used.has("expected_behavior") && E.length) tail.push(`By design in ${names(E)}.`);
  if (!used.has("not_reproduced") && N.length) tail.push(`Works in ${names(N)}.`);
  if (U.length) tail.push(`${cap(names(U))}: unclear, see details.`);
  if (F.length) tail.push(`Run failed in ${names(F)}.`);
  return [`**${lead}.**`, ...tail].join(" ");
}

/** "**Fix is live in the US and Australia.**", "**Still broken in Australia.** Fix is live in the US." */
export function verifyHeadline(outcomes: CountryOutcome[]): string {
  const by = (s: Status) => outcomes.filter((o) => statusOf(o) === s).map((o) => o.country);
  const R = by("reproduced");
  const N = by("not_reproduced");
  const E = by("expected_behavior");
  const U = by("unclear");
  const F = by("failed");
  if (!R.length && !N.length && !E.length) {
    return F.length
      ? `**No clear verdict.** ${[U.length ? `${cap(names(U))}: unclear, see details.` : "", `Run failed in ${names(F)}.`].filter(Boolean).join(" ")}`
      : "**No clear verdict from TinyFish.** Open the details below, or reply \"rerun\".";
  }

  let lead: string;
  const tail: string[] = [];
  if (R.length) {
    lead = R.length === outcomes.length && R.length > 1 ? `Still broken in every country tested (${R.join(", ")})` : `Still broken in ${names(R)}`;
    if (N.length) tail.push(`Fix is live in ${names(N)}.`);
  } else if (N.length) {
    lead = `Fix is live in ${names(N)}`;
  } else {
    lead = `Still happens in ${names(E)}, but that's by design`;
  }
  if (E.length && (R.length || N.length)) tail.push(`By design in ${names(E)}.`);
  if (U.length) tail.push(`${cap(names(U))}: unclear, see details.`);
  if (F.length) tail.push(`Run failed in ${names(F)}.`);
  return [`**${lead}.**`, ...tail].join(" ");
}

/** 59.6 s -> "1m 0s", 3725 s -> "1h 2m 5s". Rounds to whole seconds first so "1m 60s" can't happen. */
export function fmtDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "?";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}

export const fmtCost = (steps?: number | null) =>
  typeof steps === "number" ? `$${(steps * PRICE_PER_STEP_USD).toFixed(2)}` : "n/a";

/** Table cells can't hold pipes or newlines. A backslash is escaped first, so "\\|" can't undo the pipe's escape. */
const cell = (s: string) => flat(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");

/**
 * Text from TinyFish on one line, so it can't open or close a `+++` block, start a heading
 * or a code fence. Backticks become quotes for the same reason.
 */
const flat = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").replace(/\+{3,}/g, "++").trim();

/**
 * What the page and TinyFish's model wrote (summary, observed, steps, evidence): images dropped and
 * links reduced to their text. Error text keeps its links, since a 402 carries the Add money link.
 */
const pageText = (s: string) => flat(plainText(s));

function saw(o: CountryOutcome): string {
  if (!o.ok || !o.result) return firstSentence(errorText(o), 20);
  return firstSentence(pageText(o.result.summary || o.result.observed), 25) || "-";
}

function details(o: CountryOutcome, badges: Record<Status, string>): string {
  const title = `${flag(o.country)} ${cap(countryName(o.country))}: ${badges[statusOf(o)].replace(/^\S+\s/, "").toLowerCase()}`;
  let body: string;
  if (!o.ok || !o.result) {
    body = `**Error:** ${flat(errorText(o))}`;
  } else {
    // TinyFish is asked for short fields; clip anyway so an expanded block still fits on screen.
    const r = o.result;
    const steps = r.steps_taken.slice(0, MAX_STEPS).map((s, i) => `${i + 1}. ${firstSentences(pageText(s).replace(/^\s*(?:\d+[.)]|[-*•])\s+/, ""), 1, 25)}`);
    if (r.steps_taken.length > MAX_STEPS) steps.push(`…and ${r.steps_taken.length - MAX_STEPS} more`);
    body = [
      r.observed ? `**Observed:** ${firstSentences(pageText(r.observed), 2, 60)}` : "",
      steps.length ? `**Steps:**\n${steps.join("\n")}` : "",
      r.evidence ? `**Evidence:** ${clip(pageText(r.evidence), 200)}` : "",
    ].filter(Boolean).join("\n\n");
  }
  const run = o.runId ? `TinyFish run \`${o.runId.replace(/[`\s]/g, "")}\`` : "";
  return [`+++ ${title}`, body, run, "+++"].filter(Boolean).join("\n\n");
}

const MAX_STEPS = 6;

const errorText = (o: CountryOutcome) => o.error?.trim() || "no result returned";

const clip = (s: string, max: number) => (cpLength(s) > max ? `${codePoints(s, max - 1).replace(/\s+\S*$/, "")}…` : s);

/** Order in which the "rerun XX" hint suggests an untried country. */
const RERUN_HINT_ORDER = ["DE", "US", "GB", "JP", "FR", "CA", "AU"].filter((c) => (SUPPORTED_COUNTRIES as readonly string[]).includes(c));

/** A country not tried yet (here or in `alsoTried`), for the "rerun XX" hint. */
function nextCountry(outcomes: CountryOutcome[], alsoTried: string[] = []): string {
  const here = new Set(outcomes.map((o) => o.country));
  const tried = new Set([...here, ...alsoTried]);
  return RERUN_HINT_ORDER.find((c) => !tried.has(c)) ?? RERUN_HINT_ORDER.find((c) => !here.has(c)) ?? outcomes[0]?.country ?? "DE";
}

export interface ReportOptions {
  /** Wall-clock time for the whole check. Defaults to the slowest country (runs go in parallel). */
  wallMs?: number;
  /** Countries already checked elsewhere (earlier runs, the issue's list), kept out of the "rerun XX" hint. */
  alsoTried?: string[];
  /** Verify-fix mode: "Fix is live" / "Still broken" instead of "Works" / "Reproduced". */
  verifyFix?: boolean;
}

/** The final `response` activity body. */
export function formatReport(outcomes: CountryOutcome[], opts: ReportOptions = {}): string {
  const badges = opts.verifyFix ? VERIFY_BADGE : BADGE;
  const rows = outcomes.map(
    (o) =>
      `| ${flag(o.country)} ${o.country} | ${badges[statusOf(o)]} | ${cell(saw(o))} | ${o.steps ?? "?"} | ${fmtDuration(o.durationMs)} | ${fmtCost(o.steps)} |`,
  );
  const known = outcomes.filter((o) => typeof o.steps === "number");
  const totalSteps = known.reduce((n, o) => n + (o.steps as number), 0);
  const durations = outcomes.map((o) => o.durationMs).filter((d): d is number => typeof d === "number");
  const wall = opts.wallMs ?? (durations.length ? Math.max(...durations) : undefined);
  const total = [
    known.length ? `${totalSteps} steps` : "",
    known.length ? fmtCost(totalSteps) : "",
    wall !== undefined ? `${fmtDuration(wall)} wall clock` : "",
  ].filter(Boolean);

  return [
    headline(outcomes, opts.verifyFix),
    "| Country | Verdict | What TinyFish saw | Steps | Time | Cost |\n|---|---|---|---|---|---|\n" + rows.join("\n"),
    total.length ? `Total: ${total.join(" · ")}` : "",
    ...outcomes.map((o) => details(o, badges)),
    `Reply "rerun ${nextCountry(outcomes, opts.alsoTried)}" or "watch this daily".`,
  ].filter(Boolean).join("\n\n");
}

/** The `error` activity body when no country finished. */
export function formatAllFailed(outcomes: CountryOutcome[]): string {
  const lines = outcomes.map((o) => `- ${flag(o.country)} ${o.country}: ${flat(errorText(o))}`);
  return `TinyFish couldn't finish any run.\n\n${lines.join("\n")}\n\nReply "rerun" to try again.`;
}
