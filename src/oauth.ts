import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// https://linear.app/developers/oauth-2-0-authentication and /developers/agents
export const SCOPES = "read,write,app:assignable,app:mentionable";
const TOKEN_URL = "https://api.linear.app/oauth/token";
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
    const write = this.writes.then(async () => {
      const all = await this.load();
      all[inst.organizationId] = inst;
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      await rename(tmp, this.path);
    });
    this.writes = write.catch(() => {});
    return write;
  }
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class LinearOAuth {
  /** OAuth state -> expiry. Exposed read-only for tests. */
  readonly pendingStates = new Map<string, number>();
  private refreshing = new Map<string, Promise<string>>();

  constructor(
    private cfg: OAuthConfig,
    private store: TokenStore,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  authorizeUrl(): string {
    const now = Date.now();
    for (const [s, expires] of this.pendingStates) if (expires < now) this.pendingStates.delete(s);
    const state = randomBytes(16).toString("hex");
    this.pendingStates.set(state, now + 10 * 60_000);
    const url = new URL("https://linear.app/oauth/authorize");
    url.searchParams.set("client_id", this.cfg.clientId);
    url.searchParams.set("redirect_uri", this.cfg.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPES);
    url.searchParams.set("actor", "app");
    url.searchParams.set("state", state);
    return url.toString();
  }

  /** Exchanges the callback code, looks up the workspace and app user, stores the tokens. */
  async handleCallback(code: string, state: string): Promise<Installation> {
    const expires = this.pendingStates.get(state);
    this.pendingStates.delete(state);
    if (!expires || expires < Date.now()) throw new Error("OAuth state is missing or expired, start the install again");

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

    const inst: Installation = {
      organizationId: viewer.organization.id,
      organizationName: viewer.organization.name,
      appUserId: viewer.id,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: Date.now() + token.expires_in * 1000,
    };
    await this.store.put(inst);
    return inst;
  }

  async isInstalled(organizationId: string): Promise<boolean> {
    return Boolean(await this.store.get(organizationId));
  }

  /**
   * Returns a usable access token for the workspace. Refreshes an hour before expiry, so a token
   * handed out at the start of a 12-minute run is still good at the end of it.
   */
  async accessToken(organizationId: string): Promise<string> {
    const inst = await this.installation(organizationId);
    if (inst.expiresAt - REFRESH_MARGIN_MS > Date.now()) return inst.accessToken;
    return this.refresh(inst);
  }

  /**
   * Refreshes now, whatever expiresAt says: Linear answered 401 to `rejected`. If another caller
   * already replaced that token, returns the new one without refreshing again.
   */
  async forceRefresh(organizationId: string, rejected?: string): Promise<string> {
    const inst = await this.installation(organizationId);
    if (rejected && inst.accessToken !== rejected && inst.expiresAt - REFRESH_MARGIN_MS > Date.now()) return inst.accessToken;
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
        await this.store.put({
          ...inst,
          accessToken: t.access_token,
          refreshToken: t.refresh_token ?? inst.refreshToken,
          expiresAt: Date.now() + t.expires_in * 1000,
        });
        return t.access_token;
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
    if (!res.ok) throw new Error(`Linear token endpoint returned ${res.status}: ${await res.text()}`);
    return (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number };
  }
}
