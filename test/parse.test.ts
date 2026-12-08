import { describe, expect, it } from "vitest";
import { parseBugReport, parseCountries, readPromptContext } from "../src/parse.js";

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
