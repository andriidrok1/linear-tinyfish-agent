import { describe, expect, it } from "vitest";
import { parseSse, Semaphore, TinyFishClient, TinyFishError } from "../src/tinyfish.js";
import { runCountry } from "../src/run.js";
import { sseResponse } from "./helpers.js";

describe("parseSse", () => {
  it("reassembles events split across chunks and skips junk", async () => {
    const res = sseResponse(
      [
        { type: "STARTED", run_id: "r1", timestamp: "t" },
        { type: "PROGRESS", run_id: "r1", purpose: "Click the cart", timestamp: "t" },
        { type: "COMPLETE", run_id: "r1", status: "COMPLETED", result: { ok: true }, timestamp: "t" },
      ],
      5,
    );
    const types: string[] = [];
    for await (const ev of parseSse(res.body!)) types.push(ev.type);
    expect(types).toEqual(["STARTED", "PROGRESS", "COMPLETE"]);
  });
});

describe("TinyFishClient", () => {
  it("sends the API key and surfaces API errors", async () => {
    let headers: any;
    const client = new TinyFishClient("tf_key", (async (_url: any, init: any) => {
      headers = init.headers;
      return new Response(JSON.stringify({ error: { code: "INSUFFICIENT_CREDITS", message: "Wallet is empty" } }), { status: 402 });
    }) as typeof fetch);
    const stream = client.runSse({ url: "https://a.com", goal: "g" });
    await expect(stream.next()).rejects.toThrow("Wallet is empty (INSUFFICIENT_CREDITS).");
    expect(headers["X-API-Key"]).toBe("tf_key");
  });
});

describe("Semaphore", () => {
  it("never runs more than the limit at once", async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        sem.run(async () => {
          peak = Math.max(peak, ++active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
        }),
      ),
    );
    expect(peak).toBe(2);
  });

  it("an aborted waiter leaves the queue, so the next caller gets the slot", async () => {
    const sem = new Semaphore(1);
    let release!: () => void;
    const holder = sem.run(() => new Promise<void>((r) => (release = r)));
    const abort = new AbortController();
    const queued = sem.run(async () => "should not run", abort.signal);
    abort.abort(new Error("stopped"));
    await expect(queued).rejects.toThrow("stopped");
    const order: string[] = [];
    const next = sem.run(async () => void order.push("next"));
    release();
    await Promise.all([holder, next]);
    expect(order).toEqual(["next"]);
    expect(sem.full).toBe(false);
  });
});

describe("review fixes: TinyFish errors, retries, deadline", () => {
  const errorResponse = (status: number, error: object) => new Response(JSON.stringify({ error }), { status });

  it("keeps the code, help text and the Add money link of a 402", async () => {
    const client = new TinyFishClient("k", (async () =>
      errorResponse(402, { code: "INSUFFICIENT_CREDITS", message: "Wallet balance too low", details: { add_money_url: "https://agent.tinyfish.ai/billing" } })) as any);
    const err = await client.runSse({ url: "https://a.com", goal: "g" }).next().catch((e) => e);
    expect(err).toBeInstanceOf(TinyFishError);
    expect(err.message).toBe("Wallet balance too low (INSUFFICIENT_CREDITS). [Add money](https://agent.tinyfish.ai/billing)");
    expect(err.code).toBe("INSUFFICIENT_CREDITS");
  });

  it("retries 429 and SERVICE_BUSY with backoff, then gives up", async () => {
    const waits: number[] = [];
    let calls = 0;
    const busy = new TinyFishClient("k", (async () => (++calls < 3 ? errorResponse(503, { code: "SERVICE_BUSY", message: "busy" }) : new Response(null, { status: 200 }))) as any, "https://tf.test", {
      sleep: async (ms) => void waits.push(ms),
    });
    await busy.cancelRun("r1");
    expect(calls).toBe(3);
    expect(waits).toEqual([2000, 6000]);

    calls = 0;
    const limited = new TinyFishClient("k", (async () => (calls++, errorResponse(429, { message: "slow down" }))) as any, "https://tf.test", { sleep: async () => {} });
    await expect(limited.cancelRun("r1")).rejects.toThrow("slow down");
    expect(calls).toBe(3);

    calls = 0;
    const bad = new TinyFishClient("k", (async () => (calls++, errorResponse(400, { message: "bad" }))) as any, "https://tf.test", { sleep: async () => {} });
    await expect(bad.cancelRun("r1")).rejects.toThrow("bad");
    expect(calls).toBe(1);
  });

  it("gives up on a stream that only sends heartbeats and cancels the run", async () => {
    const cancelled: string[] = [];
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/cancel")) {
        cancelled.push(url);
        return new Response(null, { status: 200 });
      }
      let timer: any;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"type":"STARTED","run_id":"r1"}\n\n'));
            timer = setInterval(() => c.enqueue(enc.encode('data: {"type":"HEARTBEAT"}\n\n')), 5);
          },
          cancel: () => clearInterval(timer),
        }),
        { status: 200 },
      );
    }) as any;
    const client = new TinyFishClient("k", fetchImpl, "https://tf.test");
    const bug = { title: "t", url: "https://a.com", steps: [], countries: [] };
    const { outcome } = await runCountry(client, bug, "US", { timeoutMs: 50 });
    expect(outcome).toMatchObject({ ok: false, runId: "r1" });
    expect(outcome.error).toMatch(/no result after/);
    expect(cancelled).toEqual(["https://tf.test/v1/runs/r1/cancel"]);
  });

  it("refuses a semaphore size that would hang forever", () => {
    expect(() => new Semaphore(Number("two"))).toThrow(/positive integer/);
    expect(() => new Semaphore(0)).toThrow();
  });
});
