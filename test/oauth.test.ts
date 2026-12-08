import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LinearOAuth, TokenStore } from "../src/oauth.js";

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
