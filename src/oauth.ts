import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// https://linear.app/developers/oauth-2-0-authentication and /developers/agents
export const SCOPES = "read,write,app:assignable,app:mentionable";
const TOKEN_URL = "https://api.linear.app/oauth/token";
const REVOKE_URL = "https://api.linear.app/oauth/revoke";
/** How long an install link stays good, from /oauth/authorize to the callback. */
export const STATE_TTL_MS = 10 * 60_000;
/** Callback states already used, kept so a state can't be replayed. Oldest go first past the cap. */
const MAX_USED_STATES = 1000;
export const REFRESH_MARGIN_MS = 60 * 60_000;

export interface Installation {
  organizationId: string;
  organizationName: string;
  appUserId: string;
  accessToken: string;
  refreshToken?: string;
  /** ms since epoch. Linear access tokens last 24 h. */
  expiresAt: number;
}

/**
 * One JSON file, keyed by Linear organization id. Fine for a single process.
 * Writes are queued one after another and go through a uniquely named temp file, so two
 * installs or refreshes at once can't interleave and leave half a file behind.
 */
export class TokenStore {
  /** The file read once and shared, so callers on a cold cache all get (and mutate) the same object. */
  private loading?: Promise<Record<string, Installation>>;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private path: string,
    private log: (msg: string) => void = (msg) => console.error(msg),
  ) {}

  private load(): Promise<Record<string, Installation>> {
    this.loading ??= (async () => {
      let text: string | undefined;
      try {
        text = await readFile(this.path, "utf8");
      } catch (e: any) {
        if (e.code !== "ENOENT") throw e;
      }
      return text === undefined ? {} : this.parse(text);
    })();
    // A failed read (EACCES, EIO) is tried again next time instead of being cached.
    this.loading.catch(() => (this.loading = undefined));
    return this.loading;
  }

  /** A broken file is moved aside once and logged, instead of failing every webhook after it. */
  private parse(text: string): Record<string, Installation> {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {
      // fall through
    }
    const aside = `${this.path}.broken-${Date.now()}`;
    this.log(`Token file ${this.path} is not valid JSON. Moved it to ${aside}; install the app again at /oauth/authorize.`);
    void rename(this.path, aside).catch(() => {});
    return {};
  }

  async get(organizationId: string) {
    return (await this.load())[organizationId];
  }

  put(inst: Installation): Promise<void> {
    return this.update(inst.organizationId, () => inst).then(() => {});
  }

  /** Forgets a workspace's tokens. Resolves to whether there were any. */
  async delete(organizationId: string): Promise<boolean> {
    let had = false;
    await this.update(organizationId, (cur) => {
      had = Boolean(cur);
      return null;
    });
    return had;
  }

  /**
   * Reads the current entry and replaces it with what `fn` returns, in the write queue, so nothing
   * else changes the entry in between. `undefined` keeps it as is, `null` deletes it.
   * Resolves to the entry afterwards.
   */
  update(organizationId: string, fn: (current: Installation | undefined) => Installation | null | undefined): Promise<Installation | undefined> {
    const write = this.writes.then(async () => {
      const all = await this.load();
      const current = all[organizationId];
      const next = fn(current);
      if (next === undefined) return current;
      if (next === null) {
        if (!current) return undefined;
        delete all[organizationId];
      } else {
        all[organizationId] = next;
      }
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      await rename(tmp, this.path);
      return next ?? undefined;
    });
    this.writes = write.then(
      () => {},
      () => {},
    );
    return write;
  }
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Linear workspace ids allowed to install. Undefined or empty: any workspace. */
  allowedOrganizationIds?: string[];
}

/** The install went through on Linear's side, but this server doesn't serve that workspace. */
export class WorkspaceNotAllowedError extends Error {
  constructor(
    readonly organizationId: string,
    readonly organizationName: string,
  ) {
    super(`Workspace ${organizationName} (${organizationId}) is not in ALLOWED_ORGANIZATION_IDS`);
  }
}

/** The callback's state is forged, expired, reused, or from another browser. */
export class OAuthStateError extends Error {}

export class LinearOAuth {
  /** States already exchanged. Insertion order is age order, so the oldest is evicted first. */
  private usedStates = new Map<string, number>();
  private refreshing = new Map<string, Promise<string>>();
  private now: () => number;

  constructor(
    private cfg: OAuthConfig,
    private store: TokenStore,
    private fetchImpl: typeof fetch = fetch,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
  }

  /** True when ALLOWED_ORGANIZATION_IDS is unset or lists this workspace. */
  isAllowed(organizationId: string | undefined): boolean {
    const allowed = this.cfg.allowedOrganizationIds;
    if (!allowed?.length) return true;
    return Boolean(organizationId && allowed.includes(organizationId));
  }

  /**
   * A signed state: nonce, timestamp and an HMAC of both under the client secret. Nothing is stored
   * per request, so /oauth/authorize costs the same however often it's hit. The caller also puts the
   * state in a short-lived cookie, and the callback only accepts it from the same browser.
   */
  private signState(now: number): string {
    const payload = `${randomBytes(16).toString("hex")}.${now.toString(36)}`;
    return `${payload}.${this.mac(payload)}`;
  }

  private mac(payload: string): string {
    return createHmac("sha256", `oauth-state:${this.cfg.clientSecret}`).update(payload).digest("base64url");
  }

  /** Throws OAuthStateError unless `state` is ours, fresh, unused and matches the browser's cookie. */
  checkState(state: string, cookieState: string | undefined): void {
    const parts = state.split(".");
    const expired = new OAuthStateError("This install link expired or isn't valid. Start the install again.");
    if (parts.length !== 3) throw expired;
    const [nonce, ts, mac] = parts;
    const expected = Buffer.from(this.mac(`${nonce}.${ts}`));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw expired;
    const issued = parseInt(ts, 36);
    const now = this.now();
    if (!Number.isFinite(issued) || issued > now + 60_000 || now - issued > STATE_TTL_MS) throw expired;
    const cookie = Buffer.from(cookieState ?? "");
    const want = Buffer.from(state);
    if (cookie.length !== want.length || !timingSafeEqual(cookie, want)) {
      throw new OAuthStateError("This install was started in a different browser, or its cookie is gone. Start the install again in this browser.");
    }
    if (this.usedStates.has(nonce)) throw new OAuthStateError("This install link was already used. Start the install again.");
    this.usedStates.set(nonce, issued);
    if (this.usedStates.size > MAX_USED_STATES) this.usedStates.delete(this.usedStates.keys().next().value!);
  }

  /** The Linear authorize URL and the state to put in the browser's cookie. */
  authorize(): { url: string; state: string } {
    const state = this.signState(this.now());
    const url = new URL("https://linear.app/oauth/authorize");
    url.searchParams.set("client_id", this.cfg.clientId);
    url.searchParams.set("redirect_uri", this.cfg.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPES);
    url.searchParams.set("actor", "app");
    url.searchParams.set("state", state);
    return { url: url.toString(), state };
  }

  /**
   * Exchanges the callback code, looks up the workspace and app user, stores the tokens.
   * `cookieState` is the state from the browser's cookie. A workspace outside
   * ALLOWED_ORGANIZATION_IDS gets WorkspaceNotAllowedError; its token is revoked, not stored.
   */
  async handleCallback(code: string, state: string, cookieState: string | undefined): Promise<Installation> {
    this.checkState(state, cookieState);

    const token = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.cfg.redirectUri,
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
    });
    const res = await this.fetchImpl("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
      body: JSON.stringify({ query: "{ viewer { id organization { id name } } }" }),
    });
    const body: any = await res.json();
    const viewer = body?.data?.viewer;
    if (!viewer?.organization) throw new Error(`Could not read the workspace: ${JSON.stringify(body?.errors ?? body)}`);

    if (!this.isAllowed(viewer.organization.id)) {
      await this.revoke(token.access_token);
      throw new WorkspaceNotAllowedError(viewer.organization.id, viewer.organization.name);
    }

    const inst: Installation = {
      organizationId: viewer.organization.id,
      organizationName: viewer.organization.name,
      appUserId: viewer.id,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: this.now() + token.expires_in * 1000,
    };
    await this.store.put(inst);
    return inst;
  }

  async isInstalled(organizationId: string): Promise<boolean> {
    return Boolean(await this.store.get(organizationId));
  }

  /** Linear said the app was uninstalled from the workspace: forget its tokens. */
  forget(organizationId: string): Promise<boolean> {
    return this.store.delete(organizationId);
  }

  /** Best effort: a token we won't keep shouldn't stay valid on Linear's side either. */
  private async revoke(token: string): Promise<void> {
    try {
      await this.fetchImpl(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, token_type_hint: "access_token" }),
      });
    } catch {
      // nothing more to do; the token expires in 24 h anyway
    }
  }

  /**
   * Returns a usable access token for the workspace. Refreshes an hour before expiry, so a token
   * handed out at the start of a 12-minute run is still good at the end of it.
   */
  async accessToken(organizationId: string): Promise<string> {
    const inst = await this.installation(organizationId);
    if (inst.expiresAt - REFRESH_MARGIN_MS > this.now()) return inst.accessToken;
    return this.refresh(inst);
  }

  /**
   * Refreshes now, whatever expiresAt says: Linear answered 401 to `rejected`. If another caller
   * already replaced that token, returns the new one without refreshing again.
   */
  async forceRefresh(organizationId: string, rejected?: string): Promise<string> {
    const inst = await this.installation(organizationId);
    if (rejected && inst.accessToken !== rejected && inst.expiresAt - REFRESH_MARGIN_MS > this.now()) return inst.accessToken;
    return this.refresh(inst);
  }

  private async installation(organizationId: string): Promise<Installation> {
    const inst = await this.store.get(organizationId);
    if (!inst) throw new Error(`No installation for workspace ${organizationId}. Visit /oauth/authorize first.`);
    return inst;
  }

  /** One refresh at a time per workspace: Linear rotates the refresh token on use. */
  private refresh(inst: Installation): Promise<string> {
    const organizationId = inst.organizationId;
    let pending = this.refreshing.get(organizationId);
    if (pending) return pending;
    if (!inst.refreshToken) return Promise.reject(new Error("Access token expired and there is no refresh token. Reinstall the app."));
    pending = this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: inst.refreshToken,
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
    })
      .then(async (t) => {
        // Read the entry again: a reinstall (or an uninstall) while this request was out wins
        // over the refresh that started before it.
        let changed = false;
        const saved = await this.store.update(organizationId, (cur) => {
          if (!cur || cur.accessToken !== inst.accessToken || cur.refreshToken !== inst.refreshToken) {
            changed = true;
            return undefined;
          }
          return {
            ...cur,
            accessToken: t.access_token,
            refreshToken: t.refresh_token ?? cur.refreshToken,
            expiresAt: this.now() + t.expires_in * 1000,
          };
        });
        if (!saved) throw new Error(`The app was uninstalled from workspace ${organizationId} while its token was being refreshed.`);
        return changed ? saved.accessToken : t.access_token;
      })
      .finally(() => this.refreshing.delete(organizationId));
    this.refreshing.set(organizationId, pending);
    return pending;
  }

  private async tokenRequest(params: Record<string, string>) {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    if (!res.ok) throw new Error(`Linear token endpoint returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number };
  }
}
