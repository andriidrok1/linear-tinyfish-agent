import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinearOAuth, TokenStore } from "../src/oauth.js";
import { createApp } from "../src/server.js";

const secret = "whsec";
const events: any[] = [];
const oauth = new LinearOAuth({ clientId: "cid", clientSecret: "cs", redirectUri: "https://x.test/oauth/callback" }, new TokenStore("/nonexistent/tokens.json"));
const app = createApp({ webhookSecret: secret, oauth, onAgentSessionEvent: async (p) => void events.push(p), log: () => {} });
let base = "";

beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => app.close());

const post = (body: string, signature: string, delivery = crypto.randomUUID()) =>
  fetch(`${base}/webhook`, { method: "POST", body, headers: { "linear-signature": signature, "linear-delivery": delivery } });

describe("webhook endpoint", () => {
  it("rejects bad signatures with 401 and does not process them", async () => {
    const body = JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: Date.now() });
    expect((await post(body, "0".repeat(64))).status).toBe(401);
    expect(events).toEqual([]);
  });

  it("answers 200 and hands AgentSessionEvent to the agent once per delivery", async () => {
    const body = JSON.stringify({ type: "AgentSessionEvent", action: "created", webhookTimestamp: Date.now() });
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    expect((await post(body, sig, "d1")).status).toBe(200);
    expect((await post(body, sig, "d1")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe("created");
  });
});

describe("OAuth install", () => {
  it("redirects to Linear as an app with the agent scopes", async () => {
    const res = await fetch(`${base}/oauth/authorize`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("actor")).toBe("app");
    expect(url.searchParams.get("scope")).toBe("read,write,app:assignable,app:mentionable");
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses a callback with an unknown state", async () => {
    const res = await fetch(`${base}/oauth/callback?code=abc&state=forged`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("OAuth state is missing or expired");
  });
});
