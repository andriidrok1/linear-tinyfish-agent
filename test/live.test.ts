// The "Watch live" page: token, board state, routes, headers, escaping, and the link in Linear.
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReproAgent } from "../src/agent.js";
import { LIVE_LIMITS, LiveBoards, newLiveToken, TOKEN_RE, watchLabel } from "../src/live.js";
import { LinearOAuth, TokenStore } from "../src/oauth.js";
import { parseBugReport } from "../src/parse.js";
import { buildGoal, type CountryOutcome } from "../src/repro.js";
import { createApp } from "../src/server.js";
import { Semaphore, type TinyFishClient } from "../src/tinyfish.js";
import { FakeLinear } from "./helpers.js";

const done = (country: string, verdict: string, steps = 9): CountryOutcome => ({
  country,
  ok: true,
  steps,
  durationMs: 41_000,
  result: { verdict: verdict as any, summary: "Only a Join the waitlist button.", observed: "o", steps_taken: [], evidence: "e" },
});

describe("live token", () => {
  it("is 16 random bytes in base64url, different every time", () => {
    const tokens = new Set(Array.from({ length: 1000 }, newLiveToken));
    expect(tokens.size).toBe(1000);
    for (const t of tokens) expect(t).toMatch(TOKEN_RE);
    expect(Buffer.from([...tokens][0], "base64url")).toHaveLength(16);
  });

  it("isn't derived from the issue or session", () => {
    const boards = new LiveBoards();
    const a = boards.create({ title: "ENG-1 Bug", countries: ["US"] });
    const b = boards.create({ title: "ENG-1 Bug", countries: ["US"] });
    expect(a).not.toBe(b);
    expect(a).not.toMatch(/ENG|Bug/);
  });
});

describe("LiveBoards", () => {
  it("follows a run: starting, streaming URL, steps with offsets, verdict card", () => {
    let t = 1_000_000;
    const boards = new LiveBoards(() => t);
    const token = boards.create({ title: "Relay Premium shows only Join the waitlist", countries: ["US", "AU"] });
    expect(boards.snapshot(token)!.countries.map((c) => [c.country, c.flag, c.name, c.status])).toEqual([
      ["US", "🇺🇸", "US", "starting"],
      ["AU", "🇦🇺", "Australia", "starting"],
    ]);

    boards.streaming(token, "US", "https://ip-1-2-3-4.tetra-data.production.tinyfish.io/tf-x/stream/0");
    t += 5_000;
    boards.progress(token, "US", "Open the  pricing\npage");
    boards.progress(token, "US", "Open the pricing page"); // repeat: dropped
    t += 7_000;
    boards.progress(token, "US", "Read the [plan](https://evil.example) labels");
    boards.finish(token, done("US", "not_reproduced"));
    boards.finish(token, { country: "AU", ok: false, error: "run failed: proxy error" });

    const snap = boards.snapshot(token)!;
    const us = snap.countries[0];
    expect(us.status).toBe("done");
    expect(us.streamingUrl).toMatch(/^https:\/\/ip-1-2-3-4\./);
    expect(us.steps).toEqual([
      { at: 5_000, text: "Open the pricing page" },
      { at: 12_000, text: "Read the plan labels" },
    ]);
    expect(us).toMatchObject({ verdict: { key: "not_reproduced", label: "✅ Works" }, summary: "Only a Join the waitlist button.", stepsCount: 9, cost: "$0.14" });
    expect(snap.countries[1]).toMatchObject({ status: "failed", verdict: { key: "failed", label: "⚠️ Run failed" }, error: "run failed: proxy error" });
    expect(snap.finished).toBe(false);
    boards.done(token);
    expect(boards.snapshot(token)!.finished).toBe(true);
  });

  it("uses the verify-fix labels in verify mode", () => {
    const boards = new LiveBoards();
    const token = boards.create({ title: "x", countries: ["US", "AU"], verifyFix: true });
    boards.finish(token, done("US", "not_reproduced"));
    boards.finish(token, done("AU", "reproduced"));
    expect(boards.snapshot(token)!.countries.map((c) => c.verdict!.label)).toEqual(["✅ Fix is live", "❌ Still broken"]);
  });

  it("drops non-https streaming URLs and marks open countries stopped when the check ends", () => {
    const boards = new LiveBoards();
    const token = boards.create({ title: "x", countries: ["US"] });
    boards.streaming(token, "US", "javascript:alert(1)");
    expect(boards.snapshot(token)!.countries[0].streamingUrl).toBeUndefined();
    boards.done(token, "Stopped before it finished");
    expect(boards.snapshot(token)!.countries[0]).toMatchObject({ status: "failed", verdict: { label: "⚠️ Stopped" }, error: "Stopped before it finished" });
    boards.progress(token, "US", "late step"); // after the end: ignored
    expect(boards.snapshot(token)!.countries[0].steps).toEqual([]);
  });

  it("caps steps per country and the number of boards, and expires 2 h after the end", () => {
    let t = 0;
    const boards = new LiveBoards(() => t);
    const token = boards.create({ title: "x".repeat(1000), countries: ["US"] });
    for (let i = 0; i < 120; i++) boards.progress(token, "US", `step ${i} ${"y".repeat(500)}`);
    const snap = boards.snapshot(token)!;
    expect(snap.countries[0].steps).toHaveLength(LIVE_LIMITS.steps);
    expect(snap.countries[0].steps[0].text).toMatch(/^step 70 /);
    expect([...snap.countries[0].steps[0].text].length).toBeLessThanOrEqual(LIVE_LIMITS.stepChars);
    expect([...snap.title].length).toBeLessThanOrEqual(LIVE_LIMITS.titleChars);

    boards.done(token);
    t += LIVE_LIMITS.keepAfterDoneMs - 1;
    expect(boards.snapshot(token)).toBeDefined();
    t += 2;
    expect(boards.snapshot(token)).toBeUndefined();

    const first = boards.create({ title: "a", countries: ["US"] });
    for (let i = 0; i < LIVE_LIMITS.sessions; i++) boards.create({ title: "b", countries: ["US"] });
    expect(boards.size).toBe(LIVE_LIMITS.sessions);
    expect(boards.snapshot(first)).toBeUndefined();
  });

  it("expires a board nobody finished after the max age", () => {
    let t = 0;
    const boards = new LiveBoards(() => t);
    const token = boards.create({ title: "x", countries: ["US"] });
    t += LIVE_LIMITS.maxAgeMs + 1;
    expect(boards.snapshot(token)).toBeUndefined();
  });

  it("labels the link with the countries, or plain for more than 3", () => {
    expect(watchLabel(["US", "AU"])).toBe("Watch live (US + AU)");
    expect(watchLabel(["US", "AU", "DE"])).toBe("Watch live (US + AU + DE)");
    expect(watchLabel(["US", "AU", "DE", "JP"])).toBe("Watch live");
  });
});

describe("GET /live/<token>", () => {
  const boards = new LiveBoards();
  const oauth = new LinearOAuth({ clientId: "cid", clientSecret: "cs", redirectUri: "https://x.test/oauth/callback" }, new TokenStore("/nonexistent/tokens.json"));
  const app = createApp({ webhookSecret: "s", oauth, onAgentSessionEvent: async () => {}, live: boards, log: () => {} });
  let base = "";
  const evil = `</script><script>alert(1)</script><img src=x onerror=alert(2)>`;
  const token = boards.create({ title: `Pricing <b>broken</b> ${evil}`, countries: ["US", "AU"] });
  boards.streaming(token, "US", "https://ip-1.tetra-data.production.tinyfish.io/tf-1/stream/0");
  boards.progress(token, "US", `Click ${evil}`);

  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, r));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });
  afterAll(() => app.close());

  it("serves the page with no-store, noindex, no-referrer and a CSP that only frames *.tinyfish.io", async () => {
    const res = await fetch(`${base}/live/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toMatch(/noindex/);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src https://*.tinyfish.io");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|https?:\/\/(?!\*\.tinyfish\.io)/);
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1];
    const html = await res.text();
    // Every script and style element carries this response's nonce.
    expect(html.match(/<script\b[^>]*>/g)!.every((t) => t.includes(`nonce="${nonce}"`))).toBe(true);
    expect(html.match(/<style\b[^>]*>/g)!.every((t) => t.includes(`nonce="${nonce}"`))).toBe(true);
    expect(html).toContain(`/live/${token}/state.json`);
  });

  it("escapes text from the web and the issue title", async () => {
    const html = await (await fetch(`${base}/live/${token}`)).text();
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>broken</b>");
    expect(html).not.toContain("<script>alert(1)");
    expect(html.match(/<\/script>/g)).toHaveLength(2); // only our own two script elements close
    expect(html).toContain("<title>TinyFish · Pricing &#60;b&#62;broken&#60;/b&#62;");
    expect(html).toContain("\\u003cimg src=x onerror=alert(2)\\u003e"); // in the JSON, inert
    // No inline handlers or style attributes the CSP would have to allow.
    const markup = html.replace(/<script id="state"[^>]*>[^<]*<\/script>/, "");
    expect(markup).not.toMatch(/<[^>]*\s(on\w+|style)=/);
  });

  it("serves state.json with the board's shape and nothing else", async () => {
    const res = await fetch(`${base}/live/${token}/state.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["countries", "elapsedMs", "finished", "title", "verifyFix"]);
    expect(body.finished).toBe(false);
    expect(typeof body.elapsedMs).toBe("number");
    expect(body.countries[0]).toMatchObject({ country: "US", flag: "🇺🇸", status: "running", streamingUrl: "https://ip-1.tetra-data.production.tinyfish.io/tf-1/stream/0" });
    expect(body.countries[0].steps[0]).toEqual({ at: expect.any(Number), text: `Click ${evil}` });
    expect(body.countries[1]).toMatchObject({ country: "AU", status: "starting", steps: [] });
  });

  it("answers 404 for an unknown, malformed or expired token", async () => {
    for (const path of [`/live/${newLiveToken()}`, "/live/abc", "/live/..%2f..%2fetc", `/live/${newLiveToken()}/state.json`]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-robots-tag")).toMatch(/noindex/);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    expect(await (await fetch(`${base}/live/${newLiveToken()}`)).text()).toContain("This live view isn't available");
  });
});

describe("agent: the live board and the Watch live link", () => {
  function fakeTinyFish() {
    const t = {
      n: 0,
      async *runSse(req: any) {
        const id = `run_${++t.n}`;
        const c = req.proxy_config.country_code;
        yield { type: "STARTED", run_id: id, timestamp: "" };
        yield { type: "STREAMING_URL", run_id: id, streaming_url: `https://ip-${t.n}.tetra-data.production.tinyfish.io/${id}/stream/0`, timestamp: "" };
        yield { type: "PROGRESS", run_id: id, purpose: `Open the page in ${c}`, timestamp: "" };
        yield { type: "PROGRESS", run_id: id, purpose: `Scroll to the plans in ${c}`, timestamp: "" };
        yield { type: "HEARTBEAT", timestamp: "" };
        yield {
          type: "COMPLETE",
          run_id: id,
          status: "COMPLETED",
          timestamp: "",
          result: { verdict: c === "AU" ? "expected_behavior" : "not_reproduced", summary: `Seen in ${c}.`, observed: "o", steps_taken: [], evidence: "e" },
        };
      },
      async getRun() {
        return { num_of_steps: 7, started_at: null, finished_at: null };
      },
      async cancelRun() {},
      async createPageMonitor() {
        return { id: "m" };
      },
    };
    return t as unknown as TinyFishClient;
  }

  const created = {
    action: "created",
    agentSession: { id: "S", issue: { id: "I", identifier: "ENG-1", title: "Relay Premium waitlist", description: "URL: https://relay.example.com/premium\nCountries: US, AU\nSecret note: hunter2" } },
  };

  it("puts Watch live first in the session links, keeps the per-country links after it, and fills the board", async () => {
    const boards = new LiveBoards();
    const linear = new FakeLinear();
    const agent = new ReproAgent({
      tinyfish: fakeTinyFish(),
      semaphore: new Semaphore(2),
      defaultCountries: ["US"],
      progressGapMs: 0,
      log: () => {},
      live: { boards, baseUrl: "https://agent.example.app/" },
    });
    await agent.handle(created, linear);

    const sets = linear.calls.filter((c) => c.kind === "urls").map((c: any) => c.urls);
    expect(sets.length).toBe(3);
    const watch = sets[0][0];
    expect(watch.label).toBe("Watch live (US + AU)");
    expect(watch.url).toMatch(/^https:\/\/agent\.example\.app\/live\/[A-Za-z0-9_-]{22}$/);
    expect(sets[0]).toEqual([watch]);
    for (const s of sets) expect(s[0]).toEqual(watch);
    expect(sets.at(-1).map((u: any) => u.label).slice(1).sort()).toEqual(["Live browser · AU", "Live browser · US"]);

    const thought = linear.activities("thought").map((a: any) => a.body).find((b: string) => b.startsWith("Opening"));
    expect(thought).toContain(`Watch all countries side by side: ${watch.url}`);

    const token = watch.url.split("/").at(-1);
    const snap = boards.snapshot(token)!;
    expect(snap.finished).toBe(true);
    expect(snap.title).toBe("Relay Premium waitlist");
    expect(JSON.stringify(snap)).not.toContain("hunter2");
    const us = snap.countries.find((c) => c.country === "US")!;
    expect(us.steps.map((s) => s.text)).toEqual(["Open the page in US", "Scroll to the plans in US"]);
    expect(us).toMatchObject({ status: "done", verdict: { label: "✅ Works" }, summary: "Seen in US.", stepsCount: 7, cost: "$0.11" });
    expect(snap.countries.find((c) => c.country === "AU")).toMatchObject({ status: "done", verdict: { label: "ℹ️ By design" } });
  });

  it("says just Watch live for more than 3 countries", async () => {
    const boards = new LiveBoards();
    const linear = new FakeLinear();
    const agent = new ReproAgent({ tinyfish: fakeTinyFish(), semaphore: new Semaphore(4), defaultCountries: ["US", "AU", "DE", "JP"], progressGapMs: 0, log: () => {}, live: { boards, baseUrl: "https://a.app" } });
    await agent.handle({ action: "created", agentSession: { id: "S", issue: { id: "I", identifier: "E-2", title: "t", description: "URL: https://x.example" } } }, linear);
    const first = (linear.calls.find((c) => c.kind === "urls") as any).urls[0];
    expect(first.label).toBe("Watch live");
  });
});

describe("goal: scroll into view for the live viewer", () => {
  it("asks TinyFish to scroll the part of the page it reads into view, in plain words", () => {
    const goal = buildGoal(parseBugReport("Pricing broken", "URL: https://shop.example.com/pricing\n\nSteps\n1. Scroll to the plans"), "US");
    expect(goal).toContain("scroll it into view in the browser before reading it, so a person watching the live view can follow");
  });
});
