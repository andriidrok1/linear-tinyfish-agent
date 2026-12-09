// Review 5: /webhook refuses unsigned or oversized bodies before buffering them, and cuts slow ones.
import { createHmac } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinearOAuth, TokenStore } from "../src/oauth.js";
import { createApp, MAX_BODY } from "../src/server.js";

const secret = "whsec";
const events: any[] = [];
const logs: string[] = [];
const oauth = new LinearOAuth({ clientId: "c", clientSecret: "s", redirectUri: "https://x.test/cb" }, new TokenStore("/nonexistent/t.json"));
const app = createApp({ webhookSecret: secret, oauth, onAgentSessionEvent: async (p) => void events.push(p), log: (m) => logs.push(m), bodyTimeoutMs: 150 });
let port = 0;

beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, r));
  port = (app.address() as AddressInfo).port;
});
afterAll(() => app.close());

/**
 * A raw POST /webhook: sends the headers, then `chunks` one by one with `gapMs` between them.
 * Resolves with the status (or "reset" if the server dropped the connection first) and how many
 * body bytes were written before the answer came.
 */
function rawPost(headers: Record<string, string | number>, chunks: Buffer[], gapMs = 0): Promise<{ status: number | "reset"; sent: number; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let sent = 0;
    let answered = false;
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/webhook", headers }, (res) => {
      answered = true;
      res.resume();
      resolve({ status: res.statusCode!, sent, ms: Date.now() - t0 });
    });
    req.on("error", () => !answered && resolve({ status: "reset", sent, ms: Date.now() - t0 }));
    req.flushHeaders();
    (async () => {
      for (const c of chunks) {
        if (answered || req.destroyed) return;
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
        if (answered || req.destroyed) return;
        req.write(c);
        sent += c.length;
      }
      if (!answered && !req.destroyed) req.end();
    })();
  });
}

const sigOf = (body: string) => createHmac("sha256", secret).update(body).digest("hex");

describe("webhook body limits", () => {
  it("refuses a missing or malformed signature before reading the body", async () => {
    // A 1 MB body is announced but never sent: the 401 still comes right away.
    const r1 = await rawPost({ "content-length": 1_000_000 }, []);
    expect(r1.status).toBe(401);
    const r2 = await rawPost({ "content-length": 1_000_000, "linear-signature": "zz" }, []);
    expect(r2.status).toBe(401);
    expect(r1.ms).toBeLessThan(1000);
    expect(logs).toContain("rejected webhook: missing or malformed Linear-Signature");
  });

  it("answers 413 to a Content-Length over the limit without reading the body", async () => {
    const r = await rawPost({ "content-length": MAX_BODY + 1, "linear-signature": "a".repeat(64) }, []);
    expect(r.status).toBe(413);
    expect(r.sent).toBe(0);
  });

  it("stops reading a chunked body once it passes the limit, with 413, not 500", async () => {
    const chunk = Buffer.alloc(64 * 1024, "x");
    const r = await rawPost({ "linear-signature": "a".repeat(64), "transfer-encoding": "chunked" }, Array(20).fill(chunk), 5);
    expect(r.status).toBe(413);
    expect(r.sent).toBeLessThan(MAX_BODY + 3 * chunk.length);
    expect(logs.some((l) => l.includes(`body over ${MAX_BODY} bytes`))).toBe(true);
    expect(events).toEqual([]);
  });

  it("cuts a body that trickles in slower than the timeout with 408", async () => {
    const r = await rawPost({ "linear-signature": "a".repeat(64), "content-length": 100 }, Array(10).fill(Buffer.alloc(10, "x")), 50);
    expect(r.status).toBe(408);
    expect(r.ms).toBeLessThan(400);
    expect(logs.some((l) => l.includes("body took longer than"))).toBe(true);
  });

  it("still takes a normal signed webhook, and a real-size agent payload is far under the limit", async () => {
    // A created event with a long issue (3 KB description) and a mention thread in promptContext.
    const description = "Steps\n" + Array.from({ length: 40 }, (_, i) => `${i + 1}. ${"do the thing ".repeat(6)}`).join("\n");
    const payload = {
      type: "AgentSessionEvent",
      action: "created",
      organizationId: "o",
      webhookTimestamp: Date.now(),
      agentSession: { id: "s", issue: { id: "i", identifier: "ENG-1", title: "Bug", description } },
      promptContext: `<issue identifier="ENG-1"><title>Bug</title><description>${description}</description></issue>`.repeat(2),
    };
    const body = JSON.stringify(payload);
    expect(body.length).toBeLessThan(MAX_BODY / 10);
    const r = await rawPost({ "linear-signature": sigOf(body), "content-length": Buffer.byteLength(body), "linear-delivery": "d-ok" }, [Buffer.from(body)]);
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 10));
    expect(events).toHaveLength(1);
  });
});
