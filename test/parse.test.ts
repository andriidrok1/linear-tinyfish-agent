import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseBugReport, parseCountries, readPromptContext } from "../src/parse.js";
import { buildRunRequest } from "../src/repro.js";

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
    expect(bug).toEqual({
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
    expect(parseBugReport(title, description)).toEqual(want);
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
    expect(req.goal).toMatch(/Do not click purchase, subscribe or waitlist buttons \(such as "Get".*"Join the waitlist"\) and do not fill in or submit any form/);
  });

  it("still parses when Linear keeps the code fence around the body", () => {
    expect(parseBugReport(title, "```\n" + description + "\n```")).toEqual(want);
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
