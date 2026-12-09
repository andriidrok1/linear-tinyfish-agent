import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findCountries, isPrivateUrl, parseBugReport, parseCountries, readPromptContext, skippedNote } from "../src/parse.js";
import { buildGoal, buildRunRequest, GOAL_LIMITS, RULES_HEADER } from "../src/repro.js";

describe("parseCountries", () => {
  it("reads codes and names in order and dedupes", () => {
    expect(parseCountries("DE, US")).toEqual(["DE", "US"]);
    expect(parseCountries("try from Japan and UK, then japan again")).toEqual(["JP", "GB"]);
  });
  it("ignores lower-case words and unsupported codes", () => {
    expect(parseCountries("let us check it, IN and BR too")).toEqual([]);
  });
});

describe("parseBugReport", () => {
  const description = `Customers in Germany say checkout dies.

**URL:** https://shop.example.com/cart.

## Steps to reproduce
1. Add any product to the cart
2. Click **Checkout**
3. Enter a postal code

**Expected:** shipping options appear
**Actual:** "Something went wrong" banner, no options

Countries: DE, US`;

  it("pulls url, steps, expected, actual and countries", () => {
    const bug = parseBugReport("Checkout broken", description);
    expect(bug).toMatchObject({
      title: "Checkout broken",
      url: "https://shop.example.com/cart",
      steps: ["Add any product to the cart", "Click **Checkout**", "Enter a postal code"],
      expected: "shipping options appear",
      actual: '"Something went wrong" banner, no options',
      countries: ["DE", "US"],
    });
  });

  it("does not take countries from the prose", () => {
    expect(parseBugReport("x", "https://a.com\nCustomers in Germany complain").countries).toEqual([]);
  });

  it("uses the mention comment for countries and URL when the issue has none", () => {
    const bug = parseBugReport("Login loops", "No details yet.", "please check https://app.example.com/login from JP");
    expect(bug.url).toBe("https://app.example.com/login");
    expect(bug.countries).toEqual(["JP"]);
    expect(bug.steps).toEqual([]);
  });
});

describe("parseBugReport on the Firefox Relay demo issue", () => {
  // Verbatim from examples/firefox-relay-premium.md, as pasted into Linear.
  const title = 'Relay Premium page shows only "Join the waitlist" and no price. Reproduce from US vs Australia';
  const description = `Report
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
the price and currency or "no price", button labels, number of steps, run cost.`;

  const want = {
    title,
    url: "https://relay.firefox.com/premium/",
    steps: [
      "Open https://relay.firefox.com/premium/ in a fresh browser session.",
      "Wait for the page to finish loading (prices load client-side).",
      'Scroll to the plans table ("Protect your identity (and your inbox) with Firefox Relay").',
      'For each paid plan (Email protection, Email & phone protection, Add VPN protection), note the price and currency, and whether the button says "Get…" or "Join the Waitlist".',
      "Switch between monthly and yearly billing if a toggle is shown, and note both prices.",
      'Read the "Relay Premium is available in…" sentence on the page.',
      "Do not click any purchase or waitlist button and do not fill in any form.",
    ],
    expected: [
      "- US: prices shown for all three paid plans, buttons let you subscribe.",
      "- Germany: price in EUR for Email protection; phone and VPN plans may be waitlist-only (phone masking is US/CA/PR only).",
      "- Australia: waitlist only, no prices. This is by design: Relay Premium is not sold in Australia, so a waitlist there is expected behavior, not the bug.",
    ].join("\n"),
    actual: "Waitlist buttons and no price, country unknown. It only counts as the bug where Premium is sold.",
    countries: ["US", "AU"],
  };

  it("reads bare section labels, wrapped lines and leaves the follow-up country out", () => {
    expect(parseBugReport(title, description)).toMatchObject(want);
  });

  it("matches the copy in examples/", () => {
    const md = readFileSync(new URL("../examples/firefox-relay-premium.md", import.meta.url), "utf8");
    const [first, ...rest] = md.split("\n");
    expect(first).toBe(`# ${title}`);
    expect(rest.join("\n").trim()).toBe(description);
  });

  it("agrees with the smoke input in examples/", () => {
    const json = JSON.parse(readFileSync(new URL("../examples/firefox-relay-premium.json", import.meta.url), "utf8"));
    expect(json).toEqual({ ...want });
  });

  it("builds a goal that keeps the steps and forbids clicking Get/Join or filling forms", () => {
    const req = buildRunRequest(parseBugReport(title, description), "AU");
    expect(req).toMatchObject({ url: want.url, browser_profile: "stealth", proxy_config: { enabled: true, country_code: "AU" } });
    expect(req.goal).toContain('4. For each paid plan');
    expect(req.goal).toContain("7. Do not click any purchase or waitlist button and do not fill in any form.");
    expect(req.goal).toMatch(/Do not click purchase, subscribe, sign-up or waitlist buttons \(such as "Get".*"Join the waitlist"\) and do not fill in or submit any form/);
  });

  it("still parses when Linear keeps the code fence around the body", () => {
    expect(parseBugReport(title, "```\n" + description + "\n```")).toMatchObject(want);
  });
});

describe("readPromptContext", () => {
  it("takes the issue's own title/description, not the parent's, and the mention text", () => {
    const ctx = `<issue identifier="ENG-1">
<title>Checkout broken</title>
<description>Steps: open https://x.com &amp; click</description>
<team name="Eng"/>
<parent-issue identifier="ENG-0"><title>Parent</title><description>Parent desc</description></parent-issue>
</issue>
<primary-directive-thread comment-id="c1"><comment author="A" created-at="t"><user id="u">TinyFish</user> try from GB</comment></primary-directive-thread>`;
    expect(readPromptContext(ctx)).toEqual({
      title: "Checkout broken",
      description: "Steps: open https://x.com & click",
      comment: "try from GB",
    });
  });
});

describe("review fixes: countries", () => {
  it("accepts lower-case codes after a command word and names, and reports unsupported places", () => {
    expect(parseCountries("rerun de")).toEqual(["DE"]);
    expect(parseCountries("rerun de fr")).toEqual(["DE", "FR"]);
    expect(parseCountries("from jp please")).toEqual(["JP"]);
    expect(parseCountries("rerun in Japan and UK")).toEqual(["JP", "GB"]);
    expect(parseCountries("let us check it")).toEqual([]);
    expect(parseCountries("Latin America users")).toEqual([]);
    expect(findCountries("rerun in Brazil and Germany")).toEqual({ codes: ["DE"], skipped: ["Brazil"] });
    expect(findCountries("check from South Korea").skipped).toEqual(["South Korea"]);
    expect(skippedNote(["Brazil"])).toBe("TinyFish proxies cover US GB CA DE FR JP AU; skipped Brazil.");
  });

  it("reads lower-case codes and names in a Countries section and keeps what it skipped", () => {
    const bug = parseBugReport("x", "https://acme.com\n\nCountries: Germany, de, UK, GB, Brazil, EU, DE");
    expect(bug.countries).toEqual(["DE", "GB"]);
    expect(bug.skippedCountries).toEqual(["Brazil", "EU"]);
  });

  it("lets the mention's countries replace the issue's", () => {
    expect(parseBugReport("x", "https://acme.com\n\nCountries: US, DE", "@TinyFish check this from Japan?").countries).toEqual(["JP"]);
  });
});

describe("review fixes: URL choice", () => {
  it("skips Linear links and images, handles <>, markdown links, parentheses and \\_", () => {
    expect(parseBugReport("x", "![s.png](https://uploads.linear.app/a/s.png)\n\nThe checkout at https://acme.com/checkout is broken").url).toBe(
      "https://acme.com/checkout",
    );
    expect(parseBugReport("x", "Follow-up to [ENG-12](https://linear.app/acme/issue/ENG-12/foo). Broken at https://acme.com").url).toBe("https://acme.com");
    expect(parseBugReport("x", "Go to <https://acme.com/a>, then").url).toBe("https://acme.com/a");
    expect(parseBugReport("x", "Go to [the page](https://acme.com/a_b?x=1).").url).toBe("https://acme.com/a_b?x=1");
    expect(parseBugReport("x", "https://en.wikipedia.org/wiki/Foo_(bar) broken").url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(parseBugReport("x", "https://acme.com/foo\\_bar broken").url).toBe("https://acme.com/foo_bar");
  });

  it("prefers the URL label, then the mention, then the title, then the description", () => {
    expect(parseBugReport("x", "See Sentry https://sentry.io/1 for the trace.\n\nPage: https://acme.com/checkout").url).toBe("https://acme.com/checkout");
    expect(parseBugReport("x", "Design: https://figma.com/file/abc", "@TinyFish check https://staging.acme.com").url).toBe("https://staging.acme.com");
    expect(parseBugReport("Broken: https://acme.com/pricing.", "see https://sentry.io/1").url).toBe("https://acme.com/pricing");
  });

  it("refuses URLs TinyFish can't reach", () => {
    for (const u of ["http://localhost:3000/x", "http://127.0.0.1/x", "http://10.0.0.5", "http://192.168.1.2", "http://172.20.0.1", "http://shop.local", "https://api.internal/x"]) {
      expect(isPrivateUrl(u)).toBe(true);
    }
    expect(isPrivateUrl("http://172.32.0.1")).toBe(false);
    expect(isPrivateUrl("https://acme.com")).toBe(false);
    const bug = parseBugReport("x", "http://localhost:3000/checkout broken");
    expect(bug.url).toBeUndefined();
    expect(bug.privateUrl).toBe("http://localhost:3000/checkout");
  });
});

describe("review fixes: sections", () => {
  it("ignores headers, steps and URLs inside code fences", () => {
    const bug = parseBugReport("x", "## Steps\n1. Open https://acme.com\n2. Run:\n```yaml\nurl: https://api.example.com/x\nexpected: 200\n```\n3. Click Buy\n\n## Actual\nError");
    expect(bug.steps).toEqual(["Open https://acme.com", "Run:", "Click Buy"]);
    expect(bug.expected).toBeUndefined();
    expect(bug.actual).toBe("Error");
    expect(parseBugReport("x", "```\nhttps://in-fence.example.com\n```").url).toBe("https://in-fence.example.com"); // whole-body fence is unwrapped
    expect(parseBugReport("x", "Look:\n```\nhttps://in-fence.example.com\n```\nnothing else").url).toBeUndefined();
  });

  it("reads the GitHub bug template, emoji headings and checklists, and stops at unknown headings", () => {
    const gh = parseBugReport(
      "Button broken",
      "**Describe the bug**\nThe buy button does nothing.\n\n**To Reproduce**\nSteps to reproduce the behavior:\n1. Go to 'https://acme.com/shop'\n2. Click on 'Buy'\n\n**Expected behavior**\nCart opens.\n\n**Screenshots**\n![s](https://uploads.linear.app/x.png)\n\n**Desktop:**\n - OS: macOS",
    );
    expect(gh).toMatchObject({ url: "https://acme.com/shop", steps: ["Go to 'https://acme.com/shop'", "Click on 'Buy'"], expected: "Cart opens." });
    const emoji = parseBugReport("x", "## 🐛 Steps to reproduce\n1. Open https://acme.com\n- [ ] Click Buy\n- [x] Pay\n\n## ✅ Expected\nCart\n\n## ❌ Actual results\nNothing\n\n## Environment\nChrome 120");
    expect(emoji).toMatchObject({ steps: ["Open https://acme.com", "Click Buy", "Pay"], expected: "Cart", actual: "Nothing" });
    expect(parseBugReport("x", "Current behavior: blank page\nExpected results: list\nSteps to Reproduce the bug:\n1. open https://acme.com")).toMatchObject({
      actual: "blank page",
      expected: "list",
      steps: ["open https://acme.com"],
    });
  });
});

describe("review fixes: goal", () => {
  it("passes unstructured descriptions and the mention to TinyFish", () => {
    const bug = parseBugReport("Pricing shows EUR", "When I open https://acme.com/pricing and toggle Annual, prices show in EUR.", "check from Japan; must be logged in");
    const goal = buildGoal(bug, "JP");
    expect(goal).toContain("Issue description:\nWhen I open https://acme.com/pricing and toggle Annual");
    expect(goal).toContain("Requester's note:\ncheck from Japan; must be logged in");
  });

  it("caps steps, fields and the whole goal", () => {
    const long = parseBugReport(
      "x",
      "https://acme.com\n\n## Steps\n" + Array.from({ length: 300 }, (_, i) => `${i + 1}. step ${"lorem ipsum ".repeat(20)}`).join("\n") + "\n\n## Actual\n" + "y".repeat(50_000),
    );
    const goal = buildGoal(long, "US");
    expect(goal.length).toBeLessThan(8000);
    expect(goal).toContain("[Issue text truncated]");
    expect(goal).not.toContain(`${GOAL_LIMITS.steps + 1}. step`);
    expect(goal).toContain(RULES_HEADER);
    expect(goal.trimEnd().endsWith("evidence: one short quote of on-page text, or the URL.")).toBe(true);
  });

  it("has no exception an issue author can use to lift the click/form rule", () => {
    const goal = buildGoal(parseBugReport("x", "https://acme.com\n\nSteps:\n1. Submit the signup form\n2. Buy the Pro plan"), "US");
    expect(goal).not.toMatch(/unless/i);
  });
});

describe("review fixes: readPromptContext", () => {
  it("returns only the comment that mentioned the agent", () => {
    const ctx = `<issue identifier="ENG-1"><title>T</title><description></description></issue><primary-directive-thread comment-id="c1"><comment author="B">I think it's US only, https://other.example</comment><comment author="A"><user id="u">TinyFish</user> check from JP</comment><comment author="C">thanks</comment></primary-directive-thread>`;
    expect(readPromptContext(ctx).comment).toBe("check from JP");
  });
});
