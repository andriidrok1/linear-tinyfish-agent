// runCountry against the real TinyFishClient over a fake fetch that honours abort like Node's fetch.
import { describe, expect, it } from "vitest";
import type { BugReport } from "../src/parse.js";
import { runCountry } from "../src/run.js";
import { TinyFishClient } from "../src/tinyfish.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bug: BugReport = { title: "Bug", url: "https://shop.example.com", steps: [], countries: [] } as unknown as BugReport;

/**
 * POST /run-sse answers after `respondAfter` ms (the run exists on TinyFish from the moment the
 * request lands), sends STARTED after `startAfter` more, then nothing. Aborting the request
 * signal errors the response like real fetch does.
 */
function fakeApi(opts: { respondAfter?: number; startAfter?: number; sendStarted?: boolean }) {
  const api = { cancelled: [] as string[], aborted: false, closed: false };
  const fetchImpl = (async (url: string, init: any = {}) => {
    if (url.includes("/cancel")) {
      api.cancelled.push(url.split("/runs/")[1].split("/")[0]);
      return Response.json({});
    }
    const signal: AbortSignal | undefined = init.signal;
    const onAbort = () => (api.aborted = true);
    signal?.addEventListener("abort", onAbort, { once: true });
    await sleep(opts.respondAfter ?? 0);
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        signal?.addEventListener("abort", () => ctl.error(new DOMException("aborted", "AbortError")), { once: true });
        await sleep(opts.startAfter ?? 0);
        if (signal?.aborted || opts.sendStarted === false) return;
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ type: "STARTED", run_id: "run_1", timestamp: "" })}\n\n`));
      },
      cancel() {
        api.closed = true;
      },
    });
    return new Response(stream, { status: 200 });
  }) as unknown as typeof fetch;
  return { api, client: new TinyFishClient("k", fetchImpl, "https://tf.test") };
}

describe("runCountry: abort before STARTED", () => {
  it("Stop while the POST is in flight: reads on, cancels the run once STARTED arrives, then closes", async () => {
    const { api, client } = fakeApi({ respondAfter: 30, startAfter: 20 });
    const abort = new AbortController();
    const ids: string[] = [];
    const p = runCountry(client, bug, "US", { signal: abort.signal, onRunId: (id) => ids.push(id) });
    await sleep(5);
    abort.abort();
    expect((await p).outcome).toMatchObject({ ok: false, error: "stopped by user" });
    expect(api.cancelled).toEqual([]);
    await sleep(80);
    expect(api.cancelled).toEqual(["run_1"]);
    expect(api.closed || api.aborted).toBe(true);
    expect(ids).toEqual([]); // the late id is cancelled here, not handed to the caller
  });

  it("the deadline before STARTED also cancels the late run", async () => {
    const { api, client } = fakeApi({ respondAfter: 10, startAfter: 40 });
    const { outcome } = await runCountry(client, bug, "DE", { timeoutMs: 20 });
    expect(outcome.error).toMatch(/no result after/);
    await sleep(60);
    expect(api.cancelled).toEqual(["run_1"]);
  });

  it("gives up after the grace period and closes the request when STARTED never comes", async () => {
    const { api, client } = fakeApi({ respondAfter: 5, sendStarted: false });
    const abort = new AbortController();
    const p = runCountry(client, bug, "US", { signal: abort.signal, lateStartGraceMs: 30 });
    await sleep(15);
    abort.abort();
    await p;
    await sleep(50);
    expect(api.cancelled).toEqual([]);
    expect(api.aborted).toBe(true);
  });
});
