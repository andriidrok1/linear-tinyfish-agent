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
    const state = url.searchParams.get("state")!;
    expect(state).toMatch(/^[0-9a-f]{32}\.[0-9a-z]+\.[\w-]{43}$/);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain(`tf_oauth_state=${state};`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Max-Age=600/);
  });

  it("refuses a callback with an unknown state", async () => {
    const res = await fetch(`${base}/oauth/callback?code=abc&state=forged`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This install link expired or isn&#39;t valid");
  });
});

describe("review fixes: server", () => {
  it("answers 200 to a correctly signed but stale webhook and drops it", async () => {
    const body = JSON.stringify({ type: "AgentSessionEvent", action: "created", webhookTimestamp: Date.now() - 3600_000 });
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const before = events.length;
    const res = await post(body, sig);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("stale, ignored\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(events.length).toBe(before);
  });

  it("still rejects a stale webhook with a bad signature", async () => {
    const body = JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: Date.now() - 3600_000 });
    expect((await post(body, "1".repeat(64))).status).toBe(401);
  });

  it("serves HEAD / and a home page that links to the install", async () => {
    expect((await fetch(`${base}/`, { method: "HEAD" })).status).toBe(200);
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('href="/oauth/authorize"');
  });

  it("shows Linear's error_description and a Try again link when the install fails", async () => {
    const res = await fetch(`${base}/oauth/callback?error=access_denied&error_description=${encodeURIComponent("User <denied> it")}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("access_denied: User &#60;denied&#62; it");
    expect(html).toContain('<a href="/oauth/authorize">Try again</a>');
  });
});
