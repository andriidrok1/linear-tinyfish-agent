// Session flows the reviewers broke: races with Stop, chatty follow-ups, URL and country changes.
import { describe, expect, it } from "vitest";
import { isRunCommand, ReproAgent } from "../src/agent.js";
import { Semaphore, TinyFishError, type TinyFishClient } from "../src/tinyfish.js";
import { FakeLinear } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Like fetch: rejects as soon as `signal` aborts. */
const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/**
 * A TinyFish stand-in that starts runs after `startDelay` ms and completes after `runMs` more.
 * It honours the request signal the way the real client's fetch does.
 */
function fakeTinyFish(opts: { startDelay?: number; runMs?: number } = {}) {
  const t = {
    requests: [] as any[],
    cancelled: [] as string[],
    monitors: 0,
    async *runSse(req: any, signal?: AbortSignal) {
      t.requests.push(req);
      const id = `run_${t.requests.length}`;
      await abortableSleep(opts.startDelay ?? 0, signal);
      yield { type: "STARTED", run_id: id, timestamp: "" };
      yield { type: "STREAMING_URL", run_id: id, streaming_url: `https://live/${id}`, timestamp: "" };
      await abortableSleep(opts.runMs ?? 1, signal);
      yield {
        type: "COMPLETE",
        run_id: id,
        status: "COMPLETED",
        timestamp: "",
        result: { verdict: "reproduced", summary: "Broken.", observed: "o", steps_taken: [], evidence: "e" },
      };
    },
    async getRun() {
      return { num_of_steps: 3, started_at: null, finished_at: null };
    },
    async cancelRun(id: string) {
      t.cancelled.push(id);
    },
    async createPageMonitor() {
      t.monitors++;
      return { id: `mon_${t.monitors}` };
    },
  };
  return t;
}

const created = (description: string, extra: any = {}) => ({
  action: "created",
  agentSession: { id: "S", issue: { id: "I", identifier: "ENG-1", title: "Bug", description }, ...extra },
});
const prompted = (body: string, signal?: string) => ({ action: "prompted", agentSession: { id: "S" }, agentActivity: { body, signal } });

function setup(tfOpts: Parameters<typeof fakeTinyFish>[0] = {}, defaults = ["US"], semaphore = new Semaphore(2)) {
  const tf = fakeTinyFish(tfOpts);
  const linear = new FakeLinear();
  const agent = new ReproAgent({ tinyfish: tf as unknown as TinyFishClient, semaphore, defaultCountries: defaults, progressGapMs: 0, log: () => {} });
  return { tf, linear, agent };
}

const bodies = (linear: FakeLinear, type?: string) => linear.activities(type).map((a: any) => a.body ?? a.action);
const countriesRun = (tf: ReturnType<typeof fakeTinyFish>) => tf.requests.map((r) => r.proxy_config.country_code);

describe("Stop", () => {
  it("right after assign prevents any run, even while the first thought is still in flight", async () => {
    const { tf, linear, agent } = setup();
    const slow = linear.activity.bind(linear);
    linear.activity = async (s, c, e) => {
      await sleep(30);
      return slow(s, c, e);
    };
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(5);
    await agent.handle(prompted("", "stop"), linear);
    await run;
    expect(tf.requests).toEqual([]);
    expect(bodies(linear)).toContain("Stopped before any TinyFish run reported in.");
    expect(linear.calls.filter((c) => c.kind === "plan" || c.kind === "urls" || c.kind === "move")).toEqual([]);
  });

  it("is final: nothing is posted after the Stopped reply, and late run ids are cancelled", async () => {
    const { tf, linear, agent } = setup({ startDelay: 40, runMs: 40 }, ["US", "DE"]);
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(10);
    await agent.handle(prompted("", "stop"), linear);
    const at = linear.calls.length;
    await run;
    await sleep(60);
    expect(linear.calls.slice(at)).toEqual([]);
    // Aborted before STARTED: the stream is read on in the background and both runs cancelled.
    expect(tf.cancelled.sort()).toEqual(["run_1", "run_2"]);
    expect(bodies(linear, "response")).toEqual(["Stopped before any TinyFish run reported in."]);
  });

  it("cancels the runs that already reported in and posts no verdict", async () => {
    const { tf, linear, agent } = setup({ runMs: 100 }, ["US", "DE"]);
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(20);
    await agent.handle(prompted("stop please"), linear);
    const at = linear.calls.length;
    await run;
    expect(tf.cancelled.sort()).toEqual(["run_1", "run_2"]);
    expect(bodies(linear, "response")).toEqual(["Stopped. Cancelled 2 TinyFish run(s)."]);
    expect(linear.calls.slice(at)).toEqual([]);
  });

  it("cancels a run whose id arrives after Stop", async () => {
    const { tf, linear, agent } = setup({ startDelay: 30 });
    // A stream that ignores the abort and reports STARTED anyway.
    tf.runSse = async function* (req: any) {
      tf.requests.push(req);
      await sleep(30);
      yield { type: "STARTED", run_id: "late", timestamp: "" };
    } as any;
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(5);
    await agent.handle(prompted("", "stop"), linear);
    await run;
    await sleep(40);
    expect(tf.cancelled).toContain("late");
  });

  it("treats typed cancel as stop and mentions a running monitor", async () => {
    const { linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    await agent.handle(prompted("watch this daily"), linear);
    await agent.handle(prompted("cancel"), linear);
    expect(bodies(linear, "response").at(-1)).toMatch(/^Stopped\. Nothing was running\. The daily monitor `mon_1` keeps running; delete it/);
  });
});

describe("follow-ups", () => {
  it("chit-chat never starts runs or monitors", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    const before = tf.requests.length;
    for (const msg of ["thanks, I'll fix tomorrow", "Is this US only?", "Fixed in https://github.com/acme/web/pull/12", "don't run it again", "I will monitor it myself daily"]) {
      await agent.handle(prompted(msg), linear);
    }
    expect(tf.requests.length).toBe(before);
    expect(tf.monitors).toBe(0);
    expect(linear.activities("response").at(-1)).toMatchObject({ body: expect.stringContaining("`watch this daily`") });
  });

  it("sentences that merely start with run/try/check are not run commands", async () => {
    const sentences = ["Try not to spam us", "Run into the same thing on mobile", "check back tomorrow?"];
    for (const t of sentences) expect(isRunCommand(t), t).toBe(false);
    for (const t of ["rerun", "rerun DE", "rerun in Japan and UK", "run it again from JP", "check https://staging.x.com", "retry", "Re-run please", "try again", "check"]) {
      expect(isRunCommand(t), t).toBe(true);
    }
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    const before = tf.requests.length;
    for (const t of sentences) await agent.handle(prompted(t), linear);
    expect(tf.requests.length).toBe(before);
    await agent.handle(prompted("run it again from JP"), linear);
    expect(countriesRun(tf).slice(before)).toEqual(["JP"]);
  });

  it("'still working' is a thought, so the session isn't marked complete", async () => {
    const { linear, agent } = setup({ runMs: 50 });
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(10);
    await agent.handle(prompted("rerun"), linear);
    await run;
    expect(linear.activities("thought").map((a: any) => a.body)).toContain("Still working on the current run. I'll post the verdict when it's done.");
  });

  it("a second rerun right behind the first doesn't double-start runs", async () => {
    const { tf, linear, agent } = setup({ runMs: 30 });
    await agent.handle(created("URL: https://x.example"), linear);
    tf.requests.length = 0;
    await Promise.all([agent.handle(prompted("rerun"), linear), agent.handle(prompted("rerun"), linear)]);
    expect(tf.requests).toHaveLength(1);
  });

  it("creates one monitor and refuses a second", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    await agent.handle(prompted("watch this daily"), linear);
    await agent.handle(prompted("monitor it"), linear);
    expect(tf.monitors).toBe(1);
    expect(bodies(linear, "response").at(-1)).toMatch(/Already watching .* delete monitor `mon_1`/);
  });

  it("a second watch while the monitor is being created says so, without a placeholder id", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    const create = tf.createPageMonitor;
    tf.createPageMonitor = async () => (await sleep(20), create());
    await Promise.all([agent.handle(prompted("watch this daily"), linear), agent.handle(prompted("watch this daily"), linear)]);
    const replies = bodies(linear, "response").slice(-2);
    expect(replies[0]).toBe("A monitor for https://x.example is being created right now. Its id will be posted in this thread when it's ready.");
    expect(replies[1]).toMatch(/^Watching https:\/\/x.example every day.*`mon_1`/s);
    expect(replies.join(" ")).not.toContain("being created)");
    expect(tf.monitors).toBe(1);
  });

  it("a TinyFish error from monitor creation is posted as is, Add money link included", async () => {
    const { linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    const msg = "Wallet empty (INSUFFICIENT_BALANCE). [Add money](https://agent.tinyfish.ai/billing)";
    (agent as any).deps.tinyfish.createPageMonitor = async () => {
      throw new TinyFishError(msg, "INSUFFICIENT_BALANCE", 402);
    };
    await agent.handle(prompted("watch this daily"), linear);
    const last = linear.activities().at(-1) as any;
    expect(last).toEqual({ type: "error", body: `Couldn't create the monitor. ${msg}` });
    expect(last.body).not.toContain("Something broke");
  });

  it("a URL in the run command replaces the stored one", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://prod.example.com\nCountries: JP"), linear);
    await agent.handle(prompted("rerun on <https://staging.example.com/checkout>, please"), linear);
    expect(tf.requests.map((r) => `${r.url} ${r.proxy_config.country_code}`)).toEqual([
      "https://prod.example.com JP",
      "https://staging.example.com/checkout JP",
    ]);
  });

  it("refuses private URLs without running", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("Broken at http://localhost:3000/checkout"), linear);
    expect(tf.requests).toEqual([]);
    expect(bodies(linear, "elicitation")[0]).toMatch(/only reach public URLs/);
    await agent.handle(prompted("rerun http://192.168.1.4/x"), linear);
    expect(tf.requests).toEqual([]);
  });
});

describe("countries and URLs across paths", () => {
  it("a rerun replaces the live-browser links instead of piling them up", async () => {
    const { linear, agent } = setup({}, ["US"]);
    await agent.handle(created("URL: https://x.example"), linear);
    await agent.handle(prompted("rerun JP"), linear);
    const sets = linear.calls.filter((c) => c.kind === "urls").map((c: any) => c.urls);
    expect(sets).toEqual([[{ label: "Live browser · US", url: "https://live/run_1" }], [{ label: "Live browser · JP", url: "https://live/run_2" }]]);
  });

  it("after refusing a private URL in a rerun, takes a bare public URL as the answer", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    const before = tf.requests.length;
    await agent.handle(prompted("rerun http://localhost:3000/checkout"), linear);
    expect(linear.activities().at(-1)).toMatchObject({ type: "elicitation" });
    await agent.handle(prompted("https://staging.example.com/checkout"), linear);
    expect(tf.requests.slice(before).map((r) => r.url)).toEqual(["https://staging.example.com/checkout"]);
  });

  it("keeps the issue's countries when it asks for a URL first, and takes a bare URL as the answer", async () => {
    const { tf, linear, agent } = setup({}, ["US", "DE"]);
    await agent.handle(created("checkout is broken\n\nCountries: JP"), linear);
    expect(tf.requests).toEqual([]);
    await agent.handle(prompted("<https://acme.com/checkout>"), linear);
    expect(tf.requests.map((r) => `${r.url} ${r.proxy_config.country_code}`)).toEqual(["https://acme.com/checkout JP"]);
  });

  it("takes a bare URL with countries while waiting, but not chatter with a URL", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("checkout is broken"), linear);
    await agent.handle(prompted("Fixed in https://github.com/acme/web/pull/12"), linear);
    expect(tf.requests).toEqual([]);
    await agent.handle(prompted("https://acme.com/checkout de, fr"), linear);
    expect(countriesRun(tf)).toEqual(["DE", "FR"]);
  });

  it("keeps the issue's countries after a restart", async () => {
    const { tf, linear, agent } = setup({}, ["US", "DE"]);
    linear.issue = { id: "I", identifier: "ENG-1", title: "Bug", description: "URL: https://x.example\nCountries: JP, AU" };
    await agent.handle(prompted("rerun"), linear);
    expect(countriesRun(tf)).toEqual(["JP", "AU"]);
  });

  it("after a restart, the rerun hint doesn't suggest a country from the issue's list", async () => {
    const { linear, agent } = setup({}, ["US", "DE"]);
    linear.issue = { id: "I", identifier: "ENG-1", title: "Bug", description: "URL: https://x.example\nCountries: US, GB" };
    await agent.handle(prompted("rerun DE"), linear);
    expect(bodies(linear, "response").at(-1)).toMatch(/Reply "rerun JP" or "watch this daily"\.$/);
  });

  it("the rerun hint skips countries tried earlier in the session", async () => {
    const { linear, agent } = setup({}, ["DE"]);
    await agent.handle(created("URL: https://x.example"), linear);
    await agent.handle(prompted("rerun US"), linear);
    expect(bodies(linear, "response").at(-1)).toMatch(/Reply "rerun GB"/);
  });

  it("reads lower-case codes and names, and notes unsupported ones", async () => {
    const { tf, linear, agent } = setup();
    await agent.handle(created("URL: https://x.example"), linear);
    tf.requests.length = 0;
    await agent.handle(prompted("rerun de"), linear);
    await agent.handle(prompted("rerun in Japan and UK"), linear);
    expect(countriesRun(tf)).toEqual(["DE", "JP", "GB"]);
    await agent.handle(prompted("rerun in Brazil"), linear);
    expect(countriesRun(tf)).toHaveLength(3);
    expect(bodies(linear, "response").at(-1)).toMatch(/^TinyFish proxies cover US GB CA DE FR JP AU; skipped Brazil\. Nothing was run/);
    await agent.handle(prompted("rerun Germany and Brazil"), linear);
    expect(bodies(linear, "thought").at(-1)).toMatch(/skipped Brazil\.$/);
  });

  it("uses only the comment that mentioned the agent", async () => {
    const { tf, linear, agent } = setup({}, ["US"]);
    await agent.handle(
      created("URL: https://x.example", {
        comment: { body: "@TinyFish check this from Japan" },
      }),
      linear,
    );
    expect(countriesRun(tf)).toEqual(["JP"]);
  });
});

describe("capacity and shutdown", () => {
  const createdIn = (id: string) => ({ ...created("URL: https://x.example"), agentSession: { ...created("URL: https://x.example").agentSession, id } });
  const promptedIn = (id: string, body: string, signal?: string) => ({ ...prompted(body, signal), agentSession: { id } });
  const lastType = (linear: FakeLinear) => linear.activities().at(-1)?.type;

  it("Stop on a session queued for a slot frees it at once: the next rerun runs and ends on a verdict", async () => {
    const { tf, linear: la, agent } = setup({ runMs: 120 }, ["US", "DE"]);
    const lb = new FakeLinear();
    const a = agent.handle(createdIn("A"), la); // holds both slots
    await sleep(10);
    const b = agent.handle(createdIn("B"), lb); // queued
    await sleep(10);
    await agent.handle(promptedIn("B", "", "stop"), lb);
    expect(bodies(lb, "response")).toEqual(["Stopped before any TinyFish run reported in."]);
    const rerun = agent.handle(promptedIn("B", "rerun"), lb);
    await sleep(5);
    await agent.handle(promptedIn("B", "watch this daily"), lb); // mid-run: "still working"
    await Promise.all([a, b, rerun]);
    expect(bodies(lb, "thought")).toContain("Still working on the current run. I'll post the verdict when it's done.");
    expect(bodies(lb, "response").at(-1)).toMatch(/Reproduced/);
    expect(lastType(lb)).toBe("response");
    expect(tf.requests).toHaveLength(4); // A's two, then B's rerun; the stopped attempt never ran
  });

  it("after Stop, the plan's unfinished steps are marked canceled", async () => {
    const { linear, agent } = setup({ runMs: 100 }, ["US", "DE"]);
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(20);
    await agent.handle(prompted("", "stop"), linear);
    await run;
    const plans = linear.calls.filter((c) => c.kind === "plan");
    expect((plans.at(-1) as any).plan.map((p: any) => p.status)).toEqual(["canceled", "canceled", "canceled"]);
    expect(lastType(linear)).toBe("response");
  });

  it("says when it waits for a free TinyFish slot", async () => {
    const semaphore = new Semaphore(1);
    const { linear, agent } = setup({ runMs: 5 }, ["US", "DE"], semaphore);
    await agent.handle(created("URL: https://x.example"), linear);
    expect(bodies(linear, "thought")).toContain("Waiting for a free TinyFish slot: other runs are using this account's concurrency limit.");
  });

  it("cancels runs on shutdown and tells the session to rerun", async () => {
    const { tf, linear, agent } = setup({ runMs: 200 }, ["US"]);
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(20);
    expect(await agent.shutdown()).toBe(1);
    await run;
    expect(tf.cancelled).toEqual(["run_1"]);
    expect(bodies(linear, "error")).toEqual(['The server restarted, so the TinyFish run was cancelled. Reply "rerun" to start it again.']);
    expect(linear.activities("response")).toEqual([]);
    const plans = linear.calls.filter((c) => c.kind === "plan");
    expect((plans.at(-1) as any).plan.map((p: any) => p.status)).toEqual(["canceled", "canceled"]);
  });
});

describe("review 5: shutdown waits for late-start cancels and only says cancelled when it was", () => {
  const withOrg = (p: any, organizationId = "org1") => ({ ...p, organizationId });

  it("a run that reports STARTED after the shutdown signal is cancelled before shutdown() returns", async () => {
    const { tf, linear, agent } = setup({ startDelay: 60, runMs: 200 }, ["US"]);
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(15); // the POST is out, STARTED not yet
    expect(tf.cancelled).toEqual([]);
    expect(await agent.shutdown()).toBe(1);
    // No extra wait: shutdown itself waited for STARTED and the cancel.
    expect(tf.cancelled).toEqual(["run_1"]);
    expect(agent.pendingLateCancels).toBe(0);
    expect(bodies(linear, "error")).toEqual(['The server restarted, so the TinyFish run was cancelled. Reply "rerun" to start it again.']);
    await run;
  });

  it("says it couldn't confirm the cancel when STARTED never comes within the grace period", async () => {
    const tf = fakeTinyFish({ startDelay: 5000 });
    const linear = new FakeLinear();
    const agent = new ReproAgent({
      tinyfish: tf as unknown as TinyFishClient,
      semaphore: new Semaphore(2),
      defaultCountries: ["US"],
      lateStartGraceMs: 40,
      log: () => {},
    });
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(10);
    const t0 = Date.now();
    await agent.shutdown();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30);
    expect(tf.cancelled).toEqual([]);
    const [notice] = bodies(linear, "error");
    expect(notice).toMatch(/couldn't confirm that 1 TinyFish run\(s\) were cancelled/);
    expect(notice).not.toMatch(/so the TinyFish run was cancelled/);
    await run;
  });

  it("says it couldn't confirm when the cancel call fails", async () => {
    const { tf, linear, agent } = setup({ runMs: 200 }, ["US"]);
    tf.cancelRun = async () => {
      throw new Error("TinyFish 500");
    };
    const run = agent.handle(created("URL: https://x.example"), linear);
    await sleep(20);
    await agent.shutdown();
    expect(bodies(linear, "error")[0]).toMatch(/couldn't confirm that 1 TinyFish run\(s\) were cancelled/);
    await run;
  });

  it("a check still waiting for a slot isn't called cancelled", async () => {
    const semaphore = new Semaphore(1);
    const { linear: la, agent } = setup({ runMs: 200 }, ["US"], semaphore);
    const lb = new FakeLinear();
    const a = agent.handle(created("URL: https://x.example"), la);
    await sleep(10);
    const b = agent.handle({ ...created("URL: https://y.example"), agentSession: { ...created("URL: https://y.example").agentSession, id: "B" } }, lb);
    await sleep(10);
    await agent.shutdown();
    expect(bodies(lb, "error")).toEqual(['The server restarted, so this check stopped before it finished. Reply "rerun" to start it again.']);
    await Promise.all([a, b]);
  });

  it("an uninstall drops the workspace's sessions and stops their runs without posting", async () => {
    const { tf, linear, agent } = setup({ runMs: 200 }, ["US"]);
    const other = new FakeLinear();
    const run = agent.handle(withOrg(created("URL: https://x.example"), "org1"), linear);
    const keep = agent.handle(withOrg({ ...created("URL: https://y.example"), agentSession: { ...created("URL: https://y.example").agentSession, id: "K" } }, "org2"), other);
    await sleep(20);
    const before = linear.calls.length;
    expect(await agent.dropOrganization("org1")).toBe(1);
    await run;
    expect(tf.cancelled).toEqual(["run_1"]);
    expect(linear.calls.length).toBe(before); // nothing posted: the token is gone
    // A follow-up in the dropped session starts from scratch (it isn't remembered).
    expect((agent as any).sessions.has("S")).toBe(false);
    expect((agent as any).sessions.has("K")).toBe(true);
    await keep;
    expect(bodies(other, "response").at(-1)).toMatch(/Reproduced/);
  });
});

describe("review 5: text from TinyFish and the issue in activities", () => {
  it("progress actions drop links and images and never split an emoji", async () => {
    const { progressAction } = await import("../src/agent.js");
    expect(progressAction("US", "Open [the pricing page](https://evil.example) ![x](https://t.example/p.gif)").parameter).toBe("Open the pricing page");
    const p = progressAction("US", "x".repeat(70) + " 😀😀😀😀😀😀😀😀😀😀😀😀");
    expect(p.parameter).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(p.parameter.endsWith("…")).toBe(true);
  });

  it("the monitor name is plain text and cut by code points", async () => {
    const { tf, linear, agent } = setup();
    let name = "";
    (tf as any).createPageMonitor = async (m: any) => ((name = m.name), { id: "mon_1" });
    await agent.handle(created("URL: https://x.example"), linear);
    (agent as any).sessions.get("S").bug.title = "[Click](https://evil.example) " + "🐛".repeat(200);
    await agent.handle(prompted("watch this daily"), linear);
    expect(name.startsWith("ENG-1: Click 🐛")).toBe(true);
    expect(Array.from(name).length).toBeLessThanOrEqual(120);
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});
