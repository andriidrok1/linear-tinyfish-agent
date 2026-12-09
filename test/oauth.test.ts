import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SdkAgentLinear } from "../src/linear.js";
import type { LinearClient } from "@linear/sdk";
import { LinearOAuth, REFRESH_MARGIN_MS, TokenStore } from "../src/oauth.js";

describe("LinearOAuth.accessToken", () => {
  it("refreshes an expired token once, even with parallel callers, and saves the new pair", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");
    const store = new TokenStore(path);
    await store.put({ organizationId: "org", organizationName: "Acme", appUserId: "app", accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1 });

    const bodies: string[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      bodies.push(String(init.body));
      return Response.json({ access_token: "new", refresh_token: "r2", expires_in: 86399 });
    }) as unknown as typeof fetch;
    const oauth = new LinearOAuth({ clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, store, fetchImpl);

    expect(await Promise.all([oauth.accessToken("org"), oauth.accessToken("org")])).toEqual(["new", "new"]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("grant_type=refresh_token");
    expect(bodies[0]).toContain("refresh_token=r1");
    expect(JSON.parse(await readFile(path, "utf8")).org).toMatchObject({ accessToken: "new", refreshToken: "r2" });
  });
});

describe("review fixes: token store and tokens", () => {
  const inst = (id: string, n = 10) => ({ organizationId: id, organizationName: id, appUserId: "u", accessToken: "a".repeat(n), refreshToken: "r", expiresAt: 1 });

  it("keeps tokens.json valid under concurrent puts", async () => {
    for (let trial = 0; trial < 10; trial++) {
      const path = join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");
      const store = new TokenStore(path);
      await Promise.all([store.put(inst("A", 4000)), store.put(inst("B")), store.put(inst("C"))]);
      expect(Object.keys(JSON.parse(await readFile(path, "utf8"))).sort()).toEqual(["A", "B", "C"]);
    }
  });

  it("concurrent get and put on a cold cache can't leave the put out of the cache", async () => {
    for (let trial = 0; trial < 20; trial++) {
      const path = join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");
      await writeFile(path, JSON.stringify({ B: inst("B", 20000) }));
      const store = new TokenStore(path);
      const put = store.put(inst("A"));
      // Reads that start while the put's own read is in flight, and finish after it.
      await Promise.all([put, ...Array.from({ length: 5 }, (_, i) => new Promise((r) => setTimeout(r, i)).then(() => store.get("B")))]);
      expect(await store.get("A"), `trial ${trial}`).toBeDefined();
      expect(Object.keys(JSON.parse(await readFile(path, "utf8"))).sort()).toEqual(["A", "B"]);
    }
  });

  it("moves a broken token file aside with a clear log instead of throwing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tf-"));
    const path = join(dir, "tokens.json");
    await writeFile(path, "{not json");
    const logs: string[] = [];
    const store = new TokenStore(path, (m) => logs.push(m));
    expect(await store.get("org")).toBeUndefined();
    expect(logs[0]).toMatch(/not valid JSON.*install the app again/);
    await new Promise((r) => setTimeout(r, 10));
    expect((await readdir(dir)).some((f) => f.startsWith("tokens.json.broken-"))).toBe(true);
  });

  it("refreshes a token that expires within the hour", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");
    const store = new TokenStore(path);
    await store.put({ ...inst("org"), accessToken: "old", expiresAt: Date.now() + 30 * 60_000 });
    const fetchImpl = (async () => Response.json({ access_token: "new", expires_in: 86399 })) as unknown as typeof fetch;
    const oauth = new LinearOAuth({ clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, store, fetchImpl);
    expect(await oauth.accessToken("org")).toBe("new");
    expect(REFRESH_MARGIN_MS).toBe(60 * 60_000);
  });

  it("asks for the token on every Linear call", async () => {
    let token = "t1";
    const auth: string[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      auth.push(new Headers(init.headers).get("authorization") ?? "");
      return Response.json({ data: { agentActivityCreate: { success: true, lastSyncId: 1 } } });
    }) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const linear = new SdkAgentLinear(async () => token);
      await linear.activity("s", { type: "thought", body: "a" }).catch(() => {});
      token = "t2";
      await linear.activity("s", { type: "thought", body: "b" }).catch(() => {});
    } finally {
      vi.unstubAllGlobals();
    }
    expect(auth.map((a) => a.replace(/^Bearer /, ""))).toEqual(["t1", "t2"]);
  });

  it("forgets expired OAuth states when a new install starts", () => {
    const oauth = new LinearOAuth({ clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, new TokenStore("/nonexistent/t.json"));
    oauth.pendingStates.set("old", Date.now() - 1);
    oauth.authorizeUrl();
    expect(oauth.pendingStates.has("old")).toBe(false);
    expect(oauth.pendingStates.size).toBe(1);
  });
});

describe("Linear 401", () => {
  const setup = async (expiresAt = Date.now() + 20 * 3600_000) => {
    const path = join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");
    const store = new TokenStore(path);
    await store.put({ organizationId: "org", organizationName: "Acme", appUserId: "app", accessToken: "old", refreshToken: "r1", expiresAt });
    let refreshes = 0;
    const fetchImpl = (async () => {
      refreshes++;
      await new Promise((r) => setTimeout(r, 5));
      return Response.json({ access_token: `new${refreshes}`, refresh_token: `r${refreshes + 1}`, expires_in: 86399 });
    }) as unknown as typeof fetch;
    const oauth = new LinearOAuth({ clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, store, fetchImpl);
    return { oauth, store, refreshes: () => refreshes };
  };

  it("forceRefresh ignores expiresAt, runs once for parallel callers, and skips a token already replaced", async () => {
    const { oauth, store, refreshes } = await setup();
    expect(await oauth.accessToken("org")).toBe("old"); // looks valid for 20 h
    expect(await Promise.all([oauth.forceRefresh("org", "old"), oauth.forceRefresh("org", "old")])).toEqual(["new1", "new1"]);
    expect(refreshes()).toBe(1);
    expect(await oauth.forceRefresh("org", "old")).toBe("new1"); // a late 401 on the old token
    expect(refreshes()).toBe(1);
    expect(await store.get("org")).toMatchObject({ accessToken: "new1", refreshToken: "r2" });
  });

  it("SdkAgentLinear refreshes and retries a call once after a 401", async () => {
    const { oauth } = await setup();
    const seen: string[] = [];
    const makeClient = (token: string) =>
      ({
        async createAgentActivity() {
          seen.push(token);
          if (token === "old") throw Object.assign(new Error("Authentication required, not authenticated"), { type: "AuthenticationError", status: 401 });
          return { success: true };
        },
      }) as unknown as LinearClient;
    const linear = new SdkAgentLinear(() => oauth.accessToken("org"), (bad) => oauth.forceRefresh("org", bad), makeClient);
    await linear.activity("s", { type: "response", body: "verdict" });
    expect(seen).toEqual(["old", "new1"]);
    await linear.activity("s", { type: "response", body: "again" });
    expect(seen).toEqual(["old", "new1", "new1"]);
  });

  it("gives up after one retry, and doesn't retry other errors", async () => {
    let calls = 0;
    const always401 = () => ({ async createAgentActivity() { calls++; throw Object.assign(new Error("nope"), { status: 401 }); } }) as unknown as LinearClient;
    let refreshed = 0;
    const linear = new SdkAgentLinear(async () => "t", async () => `t${++refreshed}`, always401);
    await expect(linear.activity("s", { type: "thought", body: "x" })).rejects.toThrow("nope");
    expect([calls, refreshed]).toEqual([2, 1]);

    calls = 0;
    const boom = () => ({ async createAgentActivity() { calls++; throw new Error("rate limited"); } }) as unknown as LinearClient;
    const other = new SdkAgentLinear(async () => "t", async () => "t2", boom);
    await expect(other.activity("s", { type: "thought", body: "x" })).rejects.toThrow("rate limited");
    expect(calls).toBe(1);
  });
});
