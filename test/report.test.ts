import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_ACTIONS_PER_COUNTRY, ProgressThrottle, progressAction } from "../src/agent.js";
import { flag, fmtDuration, formatAllFailed, formatReport, headline } from "../src/report.js";
import { asReproResult, buildGoal, OUTPUT_SCHEMA, type CountryOutcome, type Verdict } from "../src/repro.js";
import { outcomesFromSmoke } from "../scripts/render-report.js";

const ok = (country: string, verdict: Verdict, summary = `${country} summary.`): CountryOutcome => ({
  country,
  ok: true,
  runId: `run-${country}`,
  steps: 5,
  durationMs: 50_000,
  result: { verdict, summary, observed: `${country} observed.`, steps_taken: ["Opened the page"], evidence: "'Join the Waitlist'" },
});
const failed = (country: string): CountryOutcome => ({ country, ok: false, error: "Site blocked the browser" });

describe("headline", () => {
  it.each([
    [[ok("US", "not_reproduced"), ok("AU", "not_reproduced")], "**Couldn't reproduce it.** Works in the US and Australia."],
    [[ok("US", "reproduced"), ok("AU", "reproduced")], "**Reproduced in every country tested (US, AU).**"],
    [[ok("JP", "reproduced")], "**Reproduced in Japan.**"],
    [[ok("US", "not_reproduced"), ok("DE", "reproduced")], "**Only happens in Germany.** Works in the US."],
    [[ok("US", "not_reproduced"), ok("AU", "expected_behavior")], "**Only happens in Australia, and that's by design.** Works in the US."],
    [[ok("AU", "expected_behavior")], "**Happens in Australia, but that's by design.**"],
    [
      [ok("US", "not_reproduced"), ok("AU", "expected_behavior"), ok("DE", "reproduced")],
      "**Reproduced in Germany.** By design in Australia. Works in the US.",
    ],
    [[ok("US", "not_reproduced"), failed("JP")], "**Not reproduced in the US.** Run failed in Japan."],
    [[ok("US", "unclear"), ok("AU", "expected_behavior")], "**Happens in Australia, but that's by design.** The US: unclear, see details."],
    [[ok("US", "unclear"), ok("AU", "unclear")], '**No clear verdict from TinyFish.** Open the details below, or reply "rerun".'],
  ])("%#", (outcomes, want) => {
    expect(headline(outcomes)).toBe(want);
  });
});

describe("formatReport", () => {
  it("is a headline, a table, a total, collapsed details and a footer", () => {
    const body = formatReport(
      [ok("US", "not_reproduced", "Prices shown, buttons say Get Started."), ok("AU", "expected_behavior", "Waitlist | no prices.")],
      { wallMs: 82_000 },
    );
    const lines = body.split("\n");
    expect(lines[0]).toBe("**Only happens in Australia, and that's by design.** Works in the US.");
    expect(body).toContain("| Country | Verdict | What TinyFish saw | Steps | Time | Cost |");
    expect(body).toContain("| 🇺🇸 US | ✅ Works | Prices shown, buttons say Get Started. | 5 | 50s | $0.08 |");
    expect(body).toContain("| 🇦🇺 AU | ℹ️ By design | Waitlist \\| no prices. | 5 | 50s | $0.08 |");
    expect(body).toContain("Total: 10 steps · $0.16 · 1m 22s wall clock");
    expect(body).toContain("+++ 🇦🇺 Australia: by design\n\n**Observed:** AU observed.");
    expect(body).toContain("TinyFish run `run-AU`\n\n+++");
    expect(lines.at(-1)).toBe('Reply "rerun DE" or "watch this daily".');
    expect(formatReport([ok("US", "reproduced")], { alsoTried: ["DE", "GB"] }).split("\n").at(-1)).toBe('Reply "rerun JP" or "watch this daily".');
    // Everything outside the collapsed blocks fits on one screen.
    const visible = body.replace(/\n\+\+\+ [^\n]*\n[\s\S]*?\n\+\+\+/g, "");
    expect(visible.split("\n").filter(Boolean).length).toBeLessThanOrEqual(8);
  });

  it("clips long fields in the details", () => {
    const long = ok("US", "reproduced");
    long.result!.observed = "One. Two. Three. Four.";
    long.result!.steps_taken = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const body = formatReport([long]);
    expect(body).toContain("**Observed:** One. Two.\n");
    expect(body).toContain("6. f\n…and 2 more");
  });

  it("drops numbering TinyFish already put on steps", () => {
    const r = ok("DE", "reproduced");
    r.result!.steps_taken = ["1. Opened the page", "2) Clicked Ablehnen and reloaded", "- Scrolled down"];
    const body = formatReport([r]);
    expect(body).toContain("1. Opened the page\n2. Clicked Ablehnen and reloaded\n3. Scrolled down");
  });
});

describe("asReproResult", () => {
  it("reads the new schema", () => {
    expect(asReproResult({ verdict: "expected_behavior", summary: "s", observed: "o", steps_taken: ["x"], evidence: "e" })).toEqual({
      verdict: "expected_behavior",
      summary: "s",
      observed: "o",
      steps_taken: ["x"],
      evidence: "e",
    });
  });

  it("normalizes loose verdict strings", () => {
    expect(asReproResult({ verdict: "Not reproduced", observed: "o" })?.verdict).toBe("not_reproduced");
    expect(asReproResult({ verdict: "expected by design", observed: "o" })?.verdict).toBe("expected_behavior");
    expect(asReproResult({ verdict: "Reproduced", observed: "o" })?.verdict).toBe("reproduced");
  });

  it("maps the old boolean only when the text agrees with it", () => {
    expect(asReproResult({ reproduced: true, observed: "Red banner: Something went wrong." })?.verdict).toBe("reproduced");
    expect(asReproResult({ reproduced: false, observed: "Shipping options listed." })?.verdict).toBe("not_reproduced");
    expect(asReproResult({ reproduced: true, observed: "The reported bug was NOT reproduced." })?.verdict).toBe("unclear");
    expect(asReproResult({ reproduced: true, observed: "I couldn't reproduce it." })?.verdict).toBe("unclear");
    expect(asReproResult({ reproduced: true, observed: "Waitlist only, matching the Australia expected behavior." })?.verdict).toBe("unclear");
    expect(asReproResult({ reproduced: false, observed: "The bug was reproduced on the second try." })?.verdict).toBe("unclear");
  });

  it("derives a short summary from observed when there is none", () => {
    const r = asReproResult({ reproduced: false, observed: "Prices are shown for all plans. Buttons say Get Started." });
    expect(r?.summary).toBe("Prices are shown for all plans.");
  });

  it("shows text without a verdict as unclear, and rejects results with nothing in them", () => {
    expect(asReproResult({ observed: "Page loaded" })?.verdict).toBe("unclear");
    expect(asReproResult({ foo: 1 })).toBeUndefined();
    expect(asReproResult("done")).toBeUndefined();
    expect(asReproResult(null)).toBeUndefined();
  });
});

describe("goal and schema", () => {
  const bug = { title: "t", url: "https://a.example", steps: ["Open it"], expected: "e", actual: "a", countries: [] };

  it("asks for a verdict enum and short fields", () => {
    expect(OUTPUT_SCHEMA.required).toEqual(["verdict", "summary", "observed", "steps_taken", "evidence"]);
    expect(OUTPUT_SCHEMA.properties.steps_taken.maxItems).toBe(6);
  });

  it("defines each verdict for the proxy's country", () => {
    const goal = buildGoal(bug, "AU");
    expect(goal).toContain("proxy in Australia (AU)");
    expect(goal).toContain('"reproduced": you saw the reported actual behavior yourself, and neither the issue nor the site says it is intended for Australia.');
    expect(goal).toContain('"not_reproduced"');
    expect(goal).toContain('"expected_behavior": you saw the reported behavior, but it is how the site is meant to work in Australia (by design).');
    expect(goal).toContain("under 25 words");
    expect(goal).toContain("at most 2 sentences");
    expect(goal).toContain("at most 6 short items");
  });

  it("lets the site itself make something by design, not only the issue", () => {
    const goal = buildGoal(bug, "AU");
    expect(goal).toContain("Use it when the expected behavior above says so, or when the site itself states it");
    expect(goal).toContain("Australia is missing from the site's own list of countries where the product or feature is available");
    expect(goal).toContain("Quote that statement in evidence. Do not guess that something is by design without such a statement.");
  });
});

describe("progress actions", () => {
  it("prefixes the TinyFish purpose with the country flag and clips it", () => {
    expect(flag("GB")).toBe("🇬🇧");
    expect(progressAction("US", "Extract pricing plans, prices, and availability info from premium page")).toEqual({
      type: "action",
      action: "🇺🇸 TinyFish",
      parameter: "Extract pricing plans, prices, and availability info from premium page",
    });
    const long = progressAction("AU", "word ".repeat(40)).parameter;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("word…")).toBe(true);
  });

  it(`posts at most ${MAX_ACTIONS_PER_COUNTRY} actions per country by default`, () => {
    let t = 0;
    const throttle = new ProgressThrottle(0, undefined, () => t++);
    const posted = Array.from({ length: 20 }, (_, i) => throttle.shouldPost("US", `step ${i}`)).filter(Boolean);
    expect(posted).toHaveLength(MAX_ACTIONS_PER_COUNTRY);
    expect(throttle.shouldPost("AU", "step 0")).toBe(true);
  });
});

describe("the first live smoke run (old schema)", () => {
  const record = JSON.parse(readFileSync(new URL("./fixtures/relay-smoke-2026-12-08.json", import.meta.url), "utf8"));

  it("no longer claims the bug reproduced in the US", () => {
    const { outcomes, wallMs } = outcomesFromSmoke(record);
    expect(outcomes.map((o) => o.result?.verdict)).toEqual(["unclear", "unclear"]);
    expect(wallMs).toBe(81_553);
    const body = formatReport(outcomes, { wallMs });
    expect(body).not.toMatch(/Reproduced in/);
    expect(body).toContain("Total: 12 steps · $0.19 · 1m 22s wall clock");
  });
});

describe("review fixes: report", () => {
  it("says 'Only happens in' only when every other country cleanly worked", () => {
    expect(headline([ok("US", "reproduced"), ok("DE", "not_reproduced"), failed("JP")])).toBe(
      "**Reproduced in the US.** Works in Germany. Run failed in Japan.",
    );
    expect(headline([ok("US", "reproduced"), ok("DE", "not_reproduced"), ok("JP", "unclear")])).toMatch(/^\*\*Reproduced in the US\.\*\*/);
    expect(headline([ok("US", "expected_behavior"), ok("DE", "not_reproduced"), failed("JP")])).toMatch(
      /^\*\*Happens in the US, but that's by design\.\*\*/,
    );
  });

  it("rounds durations to seconds before splitting into h/m/s", () => {
    expect(fmtDuration(59_600)).toBe("1m 0s");
    expect(fmtDuration(119_600)).toBe("2m 0s");
    expect(fmtDuration(3_725_000)).toBe("1h 2m 5s");
    expect(fmtDuration(499)).toBe("0s");
    expect(fmtDuration(NaN)).toBe("?");
    expect(fmtDuration(-5)).toBe("?");
  });

  it("keeps TinyFish text from breaking the collapsible blocks", () => {
    const evil = ok("US", "reproduced");
    evil.result!.observed = "Line one.\n+++\nInjected";
    evil.result!.steps_taken = ["Clicked\n+++ x"];
    evil.result!.evidence = "+++ evil\n```\nunclosed fence";
    const body = formatReport([evil, { country: "DE", ok: false, error: "Proxy | 502\n+++ x", runId: "r`id" }]);
    expect(body.split("\n").filter((l) => l.startsWith("+++")).map((l) => l.slice(0, 4))).toEqual(["+++ ", "+++", "+++ ", "+++"]);
    expect(body).not.toContain("```");
    expect(body).toContain("**Error:** Proxy | 502 ++ x");
    expect(body).toContain("TinyFish run `rid`");
    expect(body).not.toContain("The run failed: run failed");
  });

  it("formats all-failed without 'undefined'", () => {
    const body = formatAllFailed([{ country: "US", ok: false }, { country: "DE", ok: false, error: "line1\nline2" }]);
    expect(body).not.toContain("undefined");
    expect(body).toContain("US: no result returned");
    expect(body).toContain("DE: line1 line2");
  });

  it("does not read 'unexpected' as by design, and drops junk steps", () => {
    for (const v of ["unexpected", "not expected behavior", "not_expected_behavior"]) {
      expect(asReproResult({ verdict: v, summary: "x" })?.verdict).toBe("unclear");
    }
    expect(asReproResult({ reproduced: false, summary: "Issue reproduced successfully" })?.verdict).toBe("unclear");
    const r = asReproResult({ verdict: "reproduced", summary: "s", steps_taken: [null, { action: "Clicked Buy" }, 3, "ok"] });
    expect(r?.steps_taken).toEqual(["Clicked Buy", "3", "ok"]);
  });
});

describe("scripts main check", () => {
  it("matches paths with spaces and Windows-style paths via pathToFileURL", async () => {
    const { isMain } = await import("../scripts/is-main.js");
    const { pathToFileURL } = await import("node:url");
    const p = "/tmp/my dir/render-report.ts";
    expect(isMain(pathToFileURL(p).href, p)).toBe(true);
    expect(isMain(`file://${p}`, p)).toBe(false); // the old check would have compared this
    expect(isMain(pathToFileURL(p).href, undefined)).toBe(false);
  });
});
