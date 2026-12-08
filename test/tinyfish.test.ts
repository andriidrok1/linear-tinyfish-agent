import { describe, expect, it } from "vitest";
import { parseSse, Semaphore, TinyFishClient, TinyFishError } from "../src/tinyfish.js";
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
    await expect(stream.next()).rejects.toThrow(new TinyFishError("Wallet is empty", "INSUFFICIENT_CREDITS"));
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
});
