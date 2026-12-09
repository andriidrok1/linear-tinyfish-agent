import { describe, expect, it } from "vitest";
import { ProgressThrottle, ReproAgent } from "../src/agent.js";
import { Semaphore, TinyFishClient } from "../src/tinyfish.js";
import { FakeLinear, sseResponse } from "./helpers.js";

const ISSUE_DESCRIPTION = `**URL:** https://shop.example.com/cart
## Steps to reproduce
1. Add a product to the cart
2. Click Checkout
**Expected:** shipping options
**Actual:** error banner
Countries: US, DE`;

const created = (description = ISSUE_DESCRIPTION) => ({
  type: "AgentSessionEvent",
  action: "created",
  organizationId: "org1",
  agentSession: {
    id: "sess1",
    issue: { id: "issue1", identifier: "ENG-7", title: "Checkout broken", description },
  },
});

const prompted = (body: string, signal?: string) => ({
  type: "AgentSessionEvent",
  action: "prompted",
  agentSession: { id: "sess1" },
  agentActivity: { content: { type: "prompt", body }, signal },
});

function repro(country: string, verdict: "reproduced" | "not_reproduced" | "expected_behavior") {
  const reproduced = verdict === "reproduced";
  return [
    { type: "STARTED", run_id: `run-${country}`, timestamp: "t" },
    { type: "STREAMING_URL", run_id: `run-${country}`, streaming_url: `https://stream.tinyfish.ai/${country}`, timestamp: "t" },
    { type: "HEARTBEAT", timestamp: "t" },
    { type: "PROGRESS", run_id: `run-${country}`, purpose: "Open the cart", timestamp: "t" },
    { type: "PROGRESS", run_id: `run-${country}`, purpose: "Open the cart", timestamp: "t" },
    { type: "PROGRESS", run_id: `run-${country}`, purpose: "Click Checkout", timestamp: "t" },
    {
      type: "COMPLETE",
      run_id: `run-${country}`,
      status: "COMPLETED",
      timestamp: "t",
      result: {
        verdict,
        summary: reproduced ? "Checkout shows a red error banner." : "Shipping options listed.",
        observed: reproduced ? "Red banner: Something went wrong" : "Shipping options listed",
        steps_taken: ["Opened cart", "Clicked Checkout"],
        evidence: reproduced ? "Banner text 'Something went wrong'" : "",
      },
    },
  ];
}

/** Fake TinyFish API: SSE per country, step counts per run, monitor creation. */
function fakeTinyFish(streams: Record<string, object[] | Response>, steps: Record<string, number> = {}) {
  const requests: any[] = [];
  const fetchImpl = (async (url: string, init: any = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method: init.method ?? "GET", body });
    if (url.endsWith("/v1/automation/run-sse")) {
      const s = streams[body.proxy_config.country_code];
      return s instanceof Response ? s : sseResponse(s);
    }
    const run = url.match(/\/v1\/runs\/([^/?]+)\?/);
    if (run) {
      return Response.json({
        num_of_steps: steps[run[1]] ?? null,
        started_at: "2026-12-08T10:00:00Z",
        finished_at: "2026-12-08T10:01:30Z",
      });
    }
    if (url.endsWith("/v1/monitors")) return Response.json({ monitor: { id: "mon_123" }, run: {} }, { status: 201 });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { client: new TinyFishClient("key", fetchImpl, "https://tf.test"), requests };
}

const agentWith = (tf: TinyFishClient) =>
  new ReproAgent({ tinyfish: tf, semaphore: new Semaphore(2), defaultCountries: ["US", "DE"], progressGapMs: 0, log: () => {} });

describe("ReproAgent, created session", () => {
  it("acknowledges first, runs each country through TinyFish and posts one verdict", async () => {
    const tf = fakeTinyFish({ US: repro("US", "not_reproduced"), DE: repro("DE", "reproduced") }, { "run-US": 12, "run-DE": 20 });
    const linear = new FakeLinear();
    await agentWith(tf.client).handle(created(), linear);

    // First thing Linear sees is a thought (10 s rule).
    expect(linear.calls[0]).toEqual({ kind: "activity", content: { type: "thought", body: "Reading the bug report." }, ephemeral: false });
    expect(linear.calls).toContainEqual({ kind: "move", issueId: "issue1" });

    // Requests: one stealth run per country with proxy and schema.
    const runs = tf.requests.filter((r) => r.url.endsWith("/run-sse")).map((r) => r.body);
    expect(runs.map((r) => r.proxy_config)).toEqual([
      { enabled: true, country_code: "US" },
      { enabled: true, country_code: "DE" },
    ]);
    expect(runs[0]).toMatchObject({ url: "https://shop.example.com/cart", browser_profile: "stealth" });
    expect(runs[0].goal).toContain("1. Add a product to the cart");
    expect(runs[0].output_schema.required).toContain("verdict");
    expect(runs[0].output_schema.properties.verdict.enum).toEqual(["reproduced", "not_reproduced", "expected_behavior"]);
    expect(runs[0].goal).toContain("proxy in the US (US)");
    expect(runs[1].goal).toContain("proxy in Germany (DE)");

    // Live browser links.
    const us = { label: "Live browser · US", url: "https://stream.tinyfish.ai/US" };
    const de = { label: "Live browser · DE", url: "https://stream.tinyfish.ai/DE" };
    const urlCalls = linear.calls.filter((c) => c.kind === "urls");
    expect(urlCalls).toHaveLength(2);
    expect((urlCalls.at(-1) as any).urls.sort((a: any, b: any) => a.label.localeCompare(b.label))).toEqual([de, us]);

    // PROGRESS -> non-ephemeral actions, duplicates dropped, heartbeats ignored.
    const actions = linear.calls.filter((c) => c.kind === "activity" && c.content.type === "action");
    // 4 progress steps + one "Browser run finished" line per country.
    expect(actions).toHaveLength(6);
    expect(actions.every((a) => a.kind === "activity" && a.ephemeral === false)).toBe(true);
    expect(actions[0]).toMatchObject({ content: { action: "🇺🇸 TinyFish", parameter: "Open the cart" } });
    const finished = actions.filter((a) => a.kind === "activity" && a.content.type === "action" && a.content.parameter === "Browser run finished");
    expect(finished).toHaveLength(2);
    expect((finished[0] as any).content.result).toMatch(/ · \d+ steps · \$\d+\.\d\d/);

    // Plan: 2 countries + verdict, all completed at the end.
    const plans = linear.calls.filter((c) => c.kind === "plan");
    expect(plans[0]).toMatchObject({ plan: [{ content: "Reproduce in US" }, { content: "Reproduce in DE" }, { content: "Post verdict" }] });
    expect(plans.at(-1)).toMatchObject({ plan: [{ status: "completed" }, { status: "completed" }, { status: "completed" }] });

    // One response with verdicts, steps, time and cost from GET /v1/runs/{id}.
    const [response] = linear.activities("response");
    expect(linear.activities("response")).toHaveLength(1);
    const body = (response as { body: string }).body;
    expect(body.split("\n")[0]).toBe("**Only happens in Germany.** Works in the US.");
    expect(body).toContain("| 🇺🇸 US | ✅ Works | Shipping options listed. | 12 | 1m 30s | $0.19 |");
    expect(body).toContain("| 🇩🇪 DE | 🐛 Reproduced | Checkout shows a red error banner. | 20 | 1m 30s | $0.32 |");
    expect(body).toMatch(/^Total: 32 steps · \$0\.51 · \d+s wall clock$/m);
    expect(body).toContain("+++ 🇩🇪 Germany: reproduced\n\n**Observed:** Red banner: Something went wrong");
    expect(body).toContain('Reply "rerun GB" or "watch this daily".');
    expect(linear.activities("error")).toEqual([]);
  });

  it("falls back to default countries and leaves cost out when the step count is unknown", async () => {
    const tf = fakeTinyFish({ US: repro("US", "reproduced"), DE: repro("DE", "reproduced") });
    const linear = new FakeLinear();
    await agentWith(tf.client).handle(created("Broken at https://a.example.com"), linear);
    const body = (linear.activities("response")[0] as { body: string }).body;
    expect(body).toContain("**Reproduced in every country tested (US, DE).**");
    expect(body).toContain("| 🇺🇸 US | 🐛 Reproduced | Checkout shows a red error banner. | ? | 1m 30s | n/a |");
    expect(body).not.toContain("steps ·");
  });

  it("posts an error activity when every run fails", async () => {
    const failed = [{ type: "COMPLETE", run_id: "r", status: "FAILED", error: "Site blocked the browser", timestamp: "t" }];
    const tf = fakeTinyFish({
      US: failed,
      DE: new Response(JSON.stringify({ error: { code: "INSUFFICIENT_CREDITS", message: "Wallet is empty" } }), { status: 402 }),
    });
    const linear = new FakeLinear();
    await agentWith(tf.client).handle(created(), linear);
    expect(linear.activities("response")).toEqual([]);
    const [err] = linear.activities("error") as { body: string }[];
    expect(err.body).toContain("US: run failed: Site blocked the browser");
    expect(err.body).toContain("DE: Wallet is empty");
    const plans = linear.calls.filter((c) => c.kind === "plan");
    expect(plans.at(-1)).toMatchObject({ plan: [{ status: "canceled" }, { status: "canceled" }, { status: "completed" }] });
  });

  it("asks for a URL instead of running when the issue has none", async () => {
    const tf = fakeTinyFish({});
    const linear = new FakeLinear();
    await agentWith(tf.client).handle(created("Checkout is broken for some people"), linear);
    expect(linear.activities().map((a) => a.type)).toEqual(["thought", "elicitation"]);
    expect(tf.requests).toEqual([]);
  });
});

describe("ReproAgent, prompted session", () => {
  it("reruns only the countries named in the follow-up", async () => {
    const tf = fakeTinyFish({ US: repro("US", "not_reproduced"), DE: repro("DE", "reproduced"), JP: repro("JP", "reproduced") });
    const agent = agentWith(tf.client);
    const linear = new FakeLinear();
    await agent.handle(created(), linear);
    tf.requests.length = 0;

    await agent.handle(prompted("rerun from JP please"), linear);
    const countries = tf.requests.filter((r) => r.url.endsWith("/run-sse")).map((r) => r.body.proxy_config.country_code);
    expect(countries).toEqual(["JP"]);
    expect((linear.activities("response").at(-1) as { body: string }).body).toContain("**Reproduced in Japan.**");
  });

  it("rebuilds the bug from the issue after a restart and creates a daily Page Monitor", async () => {
    const tf = fakeTinyFish({});
    const linear = new FakeLinear();
    linear.issue = { id: "issue1", identifier: "ENG-7", title: "Checkout broken", description: ISSUE_DESCRIPTION };
    await agentWith(tf.client).handle(prompted("watch this daily"), linear);

    const monitor = tf.requests.find((r) => r.url.endsWith("/v1/monitors"));
    expect(monitor.body).toMatchObject({
      type: "fetch",
      name: "ENG-7: Checkout broken",
      config: { url: "https://shop.example.com/cart" },
      schedule_cron: "0 9 * * *",
    });
    expect((linear.activities("response")[0] as { body: string }).body).toContain("mon_123");
  });

  it("answers unknown follow-ups with what it understands", async () => {
    const tf = fakeTinyFish({});
    const linear = new FakeLinear();
    linear.issue = { id: "i", identifier: "ENG-7", title: "t", description: "https://a.com" };
    await agentWith(tf.client).handle(prompted("thanks!"), linear);
    expect(linear.activities().map((a) => a.type)).toEqual(["response"]);
    expect((linear.activities()[0] as { body: string }).body).toContain("`rerun`");
    expect(tf.requests).toEqual([]);
  });
});

describe("ProgressThrottle", () => {
  it("drops repeats and steps that come too fast, per country", () => {
    let t = 0;
    const throttle = new ProgressThrottle(2000, 3, () => t);
    expect(throttle.shouldPost("US", "a")).toBe(true);
    expect(throttle.shouldPost("DE", "a")).toBe(true);
    t = 1000;
    expect(throttle.shouldPost("US", "b")).toBe(false); // too soon
    t = 3000;
    expect(throttle.shouldPost("US", "a")).toBe(false); // repeat
    expect(throttle.shouldPost("US", "b")).toBe(true);
    t = 6000;
    expect(throttle.shouldPost("US", "c")).toBe(true);
    t = 9000;
    expect(throttle.shouldPost("US", "d")).toBe(false); // cap of 3 reached
  });
});
