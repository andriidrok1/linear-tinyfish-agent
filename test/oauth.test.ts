import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SdkAgentLinear } from "../src/linear.js";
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
