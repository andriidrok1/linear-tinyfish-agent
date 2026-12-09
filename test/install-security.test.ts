// Review 5: who may install, state bound to the browser, uninstall, refresh racing a reinstall.
import { createHmac } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinearOAuth, OAuthStateError, STATE_TTL_MS, TokenStore, WorkspaceNotAllowedError } from "../src/oauth.js";
import { createApp } from "../src/server.js";

const ORG_OK = "11111111-1111-4111-8111-111111111111";
const ORG_OTHER = "22222222-2222-4222-8222-222222222222";

const tokensPath = async () => join(await mkdtemp(join(tmpdir(), "tf-")), "tokens.json");

/** Linear's token, viewer and revoke endpoints. `org` is the workspace the "user" approved in. */
function fakeLinear(org: string, name = "Acme") {
  const calls: { url: string; body: string }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, body: String(init?.body ?? "") });
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "tok", refresh_token: "ref", expires_in: 86399 });
    if (url.endsWith("/oauth/revoke")) return new Response("", { status: 200 });
    return Response.json({ data: { viewer: { id: "app-user", organization: { id: org, name } } } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const cfg = (allowed?: string[]) => ({ clientId: "cid", clientSecret: "secret", redirectUri: "https://x.test/oauth/callback", allowedOrganizationIds: allowed });

describe("OAuth state", () => {
  it("is signed and stateless: 50k authorize calls stay fast and store nothing", () => {
    const oauth = new LinearOAuth(cfg(), new TokenStore("/nonexistent/t.json"));
    const t0 = performance.now();
    for (let i = 0; i < 50_000; i++) oauth.authorize();
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(3000);
    // The only per-request map is the used-state list, filled on callbacks, not on authorize.
    expect((oauth as any).usedStates.size).toBe(0);
  });

  it("is accepted once, from the same browser, within 10 minutes", () => {
    let now = 1_000_000;
    const oauth = new LinearOAuth(cfg(), new TokenStore("/nonexistent/t.json"), fetch, () => now);
    const { state } = oauth.authorize();
    expect(() => oauth.checkState(state, undefined)).toThrow(/different browser/);
    expect(() => oauth.checkState(state, "someone-else")).toThrow(OAuthStateError);
    oauth.checkState(state, state);
    expect(() => oauth.checkState(state, state)).toThrow(/already used/);

    const late = oauth.authorize().state;
    now += STATE_TTL_MS + 1;
    expect(() => oauth.checkState(late, late)).toThrow(/expired/);
  });

  it("rejects a state signed with another secret or tampered with", () => {
    const mine = new LinearOAuth(cfg(), new TokenStore("/nonexistent/t.json"));
    const theirs = new LinearOAuth({ ...cfg(), clientSecret: "other" }, new TokenStore("/nonexistent/t.json"));
    const forged = theirs.authorize().state;
    expect(() => mine.checkState(forged, forged)).toThrow(/expired or isn't valid/);
    const [nonce, ts, mac] = mine.authorize().state.split(".");
    const tampered = `${nonce}.${(parseInt(ts, 36) + 1).toString(36)}.${mac}`;
    expect(() => mine.checkState(tampered, tampered)).toThrow(/expired or isn't valid/);
  });

  it("keeps at most 1000 used states, oldest out first", () => {
    const oauth = new LinearOAuth(cfg(), new TokenStore("/nonexistent/t.json"));
    const first = oauth.authorize().state;
    oauth.checkState(first, first);
    for (let i = 0; i < 1000; i++) {
      const s = oauth.authorize().state;
      oauth.checkState(s, s);
    }
    expect((oauth as any).usedStates.size).toBe(1000);
    expect((oauth as any).usedStates.has(first.split(".")[0])).toBe(false);
  });
});

describe("ALLOWED_ORGANIZATION_IDS in the OAuth layer", () => {
  it("refuses another workspace after the viewer query, revokes its token and stores nothing", async () => {
    const path = await tokensPath();
    const { calls, fetchImpl } = fakeLinear(ORG_OTHER, "Strangers Inc");
    const oauth = new LinearOAuth(cfg([ORG_OK]), new TokenStore(path), fetchImpl);
    const { state } = oauth.authorize();
    const err = await oauth.handleCallback("code", state, state).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceNotAllowedError);
    expect(err.organizationId).toBe(ORG_OTHER);
    expect(calls.map((c) => c.url.replace(/^https:\/\/api\.linear\.app/, ""))).toEqual(["/oauth/token", "/graphql", "/oauth/revoke"]);
    expect(calls[2].body).toContain("token=tok");
    await expect(readFile(path, "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("installs a listed workspace", async () => {
    const path = await tokensPath();
    const oauth = new LinearOAuth(cfg([ORG_OK]), new TokenStore(path), fakeLinear(ORG_OK).fetchImpl);
    const { state } = oauth.authorize();
    expect((await oauth.handleCallback("code", state, state)).organizationId).toBe(ORG_OK);
    expect(Object.keys(JSON.parse(await readFile(path, "utf8")))).toEqual([ORG_OK]);
  });

  it("with no list, every workspace is allowed", () => {
    const oauth = new LinearOAuth(cfg(), new TokenStore("/nonexistent/t.json"));
    expect(oauth.isAllowed(ORG_OTHER)).toBe(true);
    expect(new LinearOAuth(cfg([ORG_OK]), new TokenStore("/nonexistent/t.json")).isAllowed(undefined)).toBe(false);
  });
});

describe("uninstall and refresh", () => {
  const inst = (token: string, refresh: string) => ({
    organizationId: ORG_OK,
    organizationName: "Acme",
    appUserId: "u",
    accessToken: token,
    refreshToken: refresh,
    expiresAt: Date.now() - 1,
  });

  it("forget() deletes the workspace's tokens and keeps the others", async () => {
    const path = await tokensPath();
    const store = new TokenStore(path);
    await store.put(inst("a", "r"));
    await store.put({ ...inst("b", "r"), organizationId: ORG_OTHER });
    const oauth = new LinearOAuth(cfg(), store);
    expect(await oauth.forget(ORG_OK)).toBe(true);
    expect(await oauth.forget(ORG_OK)).toBe(false);
    expect(Object.keys(JSON.parse(await readFile(path, "utf8")))).toEqual([ORG_OTHER]);
    await expect(oauth.accessToken(ORG_OK)).rejects.toThrow(/No installation/);
  });

  it("a reinstall during an in-flight refresh wins: the refresh doesn't overwrite it", async () => {
    const path = await tokensPath();
    const store = new TokenStore(path);
    await store.put(inst("old", "r-old"));
    let release!: () => void;
    const fetchImpl = (async () => {
      await new Promise<void>((r) => (release = r));
      return Response.json({ access_token: "refreshed", refresh_token: "r-refreshed", expires_in: 86399 });
    }) as unknown as typeof fetch;
    const oauth = new LinearOAuth(cfg(), store, fetchImpl);
    const pending = oauth.accessToken(ORG_OK);
    await new Promise((r) => setTimeout(r, 5));
    await store.put({ ...inst("reinstalled", "r-new"), expiresAt: Date.now() + 86_000_000 });
    release();
    expect(await pending).toBe("reinstalled");
    expect(JSON.parse(await readFile(path, "utf8"))[ORG_OK]).toMatchObject({ accessToken: "reinstalled", refreshToken: "r-new" });
  });

  it("an uninstall during an in-flight refresh doesn't bring the tokens back", async () => {
    const path = await tokensPath();
    const store = new TokenStore(path);
    await store.put(inst("old", "r-old"));
    let release!: () => void;
    const fetchImpl = (async () => {
      await new Promise<void>((r) => (release = r));
      return Response.json({ access_token: "refreshed", expires_in: 86399 });
    }) as unknown as typeof fetch;
    const oauth = new LinearOAuth(cfg(), store, fetchImpl);
    const pending = oauth.accessToken(ORG_OK).catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    await oauth.forget(ORG_OK);
    release();
    expect(String(await pending)).toMatch(/uninstalled/);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({});
  });
});

describe("server: install and webhooks with an allowlist", () => {
  const secret = "whsec";
  const events: any[] = [];
  const revoked: string[] = [];
  const logs: string[] = [];
  let path = "";
  let base = "";
  let app: ReturnType<typeof createApp>;
  let linearCalls: { url: string; body: string }[] = [];
  let org = ORG_OK;

  beforeAll(async () => {
    path = await tokensPath();
    const fetchImpl = (async (url: string, init: any) => {
      const f = fakeLinear(org, org === ORG_OK ? "Acme" : "Strangers <Inc>");
      const res = await f.fetchImpl(url, init);
      linearCalls.push(...f.calls);
      return res;
    }) as unknown as typeof fetch;
    const oauth = new LinearOAuth(cfg([ORG_OK]), new TokenStore(path), fetchImpl);
    app = createApp({
      webhookSecret: secret,
      oauth,
      clientId: "cid",
      onAgentSessionEvent: async (p) => void events.push(p),
      onOAuthRevoked: async (o) => void revoked.push(o),
      log: (m) => logs.push(m),
    });
    await new Promise<void>((r) => app.listen(0, r));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });
  afterAll(() => app.close());

  const startInstall = async () => {
    const res = await fetch(`${base}/oauth/authorize`, { redirect: "manual" });
    const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    return { state, cookie };
  };

  it("a callback without the browser's state cookie is refused and stores nothing", async () => {
    linearCalls = [];
    const { state } = await startInstall();
    const res = await fetch(`${base}/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("different browser");
    expect(linearCalls).toEqual([]); // the code was never exchanged
    expect(res.headers.get("set-cookie")).toMatch(/tf_oauth_state=; Max-Age=0/);
  });

  it("another workspace gets a clear 403 page, its token is revoked and not stored, and the log names its id", async () => {
    org = ORG_OTHER;
    linearCalls = [];
    const { state, cookie } = await startInstall();
    const res = await fetch(`${base}/oauth/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie } });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("Strangers &#60;Inc&#62; isn&#39;t one of them");
    expect(html).toContain(ORG_OTHER);
    expect(html).not.toContain("Try again");
    expect(linearCalls.at(-1)?.url).toMatch(/oauth\/revoke$/);
    expect(logs.at(-1)).toContain(`refused install from workspace Strangers <Inc> (${ORG_OTHER})`);
    await expect(readFile(path, "utf8")).rejects.toThrow(/ENOENT/);
    org = ORG_OK;
  });

  it("the listed workspace installs with the cookie, and the log line prints its id", async () => {
    const { state, cookie } = await startInstall();
    const res = await fetch(`${base}/oauth/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(logs.at(-1)).toBe(`installed in workspace Acme (${ORG_OK})`);
    // The same state can't be used twice.
    const again = await fetch(`${base}/oauth/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie } });
    expect(again.status).toBe(400);
  });

  const signed = (payload: object) => {
    const body = JSON.stringify({ webhookTimestamp: Date.now(), ...payload });
    return { body, sig: createHmac("sha256", secret).update(body).digest("hex") };
  };
  const post = ({ body, sig }: { body: string; sig: string }) =>
    fetch(`${base}/webhook`, { method: "POST", body, headers: { "linear-signature": sig, "linear-delivery": crypto.randomUUID() } });

  it("ignores (and logs) webhooks from workspaces not on the list", async () => {
    const before = events.length;
    const res = await post(signed({ type: "AgentSessionEvent", action: "created", organizationId: ORG_OTHER }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ignored\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(events.length).toBe(before);
    expect(logs.at(-1)).toContain(`from workspace ${ORG_OTHER}: not in ALLOWED_ORGANIZATION_IDS`);

    await post(signed({ type: "AgentSessionEvent", action: "created", organizationId: ORG_OK }));
    await new Promise((r) => setTimeout(r, 10));
    expect(events.length).toBe(before + 1);
  });

  it("hands our own OAuthApp/revoked to the uninstall handler, and not another app's", async () => {
    await post(signed({ type: "OAuthApp", action: "revoked", organizationId: ORG_OK, oauthClientId: "someone-else" }));
    await post(signed({ type: "OAuthApp", action: "revoked", organizationId: ORG_OK, oauthClientId: "cid" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(revoked).toEqual([ORG_OK]);
  });
});
