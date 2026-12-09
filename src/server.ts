import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { LIVE_HEADERS, liveCsp, livePage, notFoundPage, type LiveBoards } from "./live.js";
import { OAuthStateError, WorkspaceNotAllowedError, type LinearOAuth } from "./oauth.js";
import { SIGNATURE_FORMAT, verifyLinearWebhook } from "./signature.js";
import { logError } from "./text.js";

export interface ServerDeps {
  webhookSecret: string;
  oauth: Pick<LinearOAuth, "authorize" | "handleCallback" | "isAllowed">;
  /** The OAuth app's client id, to tell our own "OAuthApp revoked" webhook from another app's. */
  clientId?: string;
  /** Runs after the 200 is sent. Errors are logged, not returned to Linear. */
  onAgentSessionEvent: (payload: any) => Promise<void>;
  /** The app was uninstalled from a workspace. Runs after the 200 is sent. */
  onOAuthRevoked?: (organizationId: string) => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
  /** How long a webhook body may take to arrive. */
  bodyTimeoutMs?: number;
  /** The "Watch live" boards, served at /live/<token>. */
  live?: Pick<LiveBoards, "snapshot">;
}

/**
 * Webhook bodies above this get 413. AgentSessionEvent payloads carry the issue and the mention
 * thread in promptContext; a long issue is a few tens of KB.
 */
export const MAX_BODY = 256 * 1024;
export const BODY_TIMEOUT_MS = 10_000;

/** The cookie that ties an install's callback to the browser that started it. */
export const STATE_COOKIE = "tf_oauth_state";

/** A request we answer with `status` before (or while) reading its body. */
class EarlyResponse extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Reads at most `max` bytes within `timeoutMs`. Stops reading as soon as either is exceeded. */
function readBody(req: IncomingMessage, max: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (err: Error | undefined, body?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
      if (err) {
        req.pause();
        reject(err);
      } else resolve(body!);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) return finish(new EarlyResponse(413, `body over ${max} bytes`));
      chunks.push(chunk);
    };
    const onEnd = () => finish(undefined, Buffer.concat(chunks));
    const onError = (e: Error) => finish(e);
    const onClose = () => finish(new EarlyResponse(400, "client closed the connection mid-body"));
    const timer = setTimeout(() => finish(new EarlyResponse(408, `body took longer than ${timeoutMs / 1000} s`)), timeoutMs);
    req.on("data", onData).on("end", onEnd).on("error", onError).on("close", onClose);
  });
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The one HTML template for the few pages a person sees: home, install success, install error. */
export function page(title: string, html: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#222}a{color:#5e6ad2}</style>
<h1>${escapeHtml(title)}</h1>${html}</html>`;
}

const TRY_AGAIN = `<p><a href="/oauth/authorize">Try again</a></p>`;

export function createApp(deps: ServerDeps) {
  const log = deps.log ?? logError;
  const seenDeliveries = new Set<string>();
  const bodyTimeoutMs = deps.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  const stateCookie = (value: string, maxAge: number) =>
    `${STATE_COOKIE}=${value}; Max-Age=${maxAge}; Path=/oauth/callback; HttpOnly; Secure; SameSite=Lax`;

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (process.env.LOG_REQUESTS) console.log(`${new Date().toISOString()} ${req.method} ${url.pathname}`);
    const send = (status: number, body: string, type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
    };
    /** Answers without reading the rest of the body, then drops the connection. */
    const refuse = (status: number, body: string) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      res.end(body, () => req.destroy());
    };

    try {
      if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
        if (req.method === "HEAD") return send(200, "");
        return send(
          200,
          page("@TinyFish for Linear", `<p>Reproduces Linear bug reports in a real browser from several countries with TinyFish.</p><p><a href="/oauth/authorize">Install it in your Linear workspace</a></p>`),
          "text/html; charset=utf-8",
        );
      }

      const liveMatch = /^\/live\/([^/]+)(\/state\.json)?$/.exec(url.pathname);
      if ((req.method === "GET" || req.method === "HEAD") && liveMatch) {
        const snap = deps.live?.snapshot(liveMatch[1]);
        const nonce = randomBytes(16).toString("base64");
        const headers: Record<string, string> = { ...LIVE_HEADERS, "Content-Security-Policy": liveCsp(nonce) };
        let status = 200;
        let body: string;
        if (liveMatch[2]) {
          headers["Content-Type"] = "application/json; charset=utf-8";
          if (snap) body = JSON.stringify(snap);
          else [status, body] = [404, JSON.stringify({ error: "not found" })];
        } else {
          headers["Content-Type"] = "text/html; charset=utf-8";
          if (snap) body = livePage(liveMatch[1], snap, nonce);
          else [status, body] = [404, notFoundPage(nonce)];
        }
        res.writeHead(status, headers);
        return res.end(req.method === "HEAD" ? undefined : body);
      }

      if (req.method === "GET" && url.pathname === "/oauth/authorize") {
        const { url: location, state } = deps.oauth.authorize();
        res.writeHead(302, { Location: location, "Set-Cookie": stateCookie(state, 600), "Cache-Control": "no-store" });
        return res.end();
      }

      if (req.method === "GET" && url.pathname === "/oauth/callback") {
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        // The state cookie is single-use: cleared whatever happens next.
        res.setHeader("Set-Cookie", stateCookie("", 0));
        res.setHeader("Cache-Control", "no-store");
        const failed = (message: string, status = 400, retry = true) =>
          send(status, page("Install failed", `<p>${escapeHtml(message)}</p>${retry ? TRY_AGAIN : ""}`), "text/html; charset=utf-8");
        if (error || !code || !state) {
          const why = [error, url.searchParams.get("error_description")].filter(Boolean).join(": ");
          return failed(`Linear said: ${why || "missing code or state"}`);
        }
        let inst;
        try {
          inst = await deps.oauth.handleCallback(code, state, cookie(req, STATE_COOKIE));
        } catch (err) {
          if (err instanceof WorkspaceNotAllowedError) {
            log(
              `refused install from workspace ${err.organizationName} (${err.organizationId}): not in ALLOWED_ORGANIZATION_IDS. ` +
                `To serve it, add ${err.organizationId} to ALLOWED_ORGANIZATION_IDS and restart.`,
            );
            return failed(
              `This @TinyFish server only serves the workspaces its operator listed, and ${err.organizationName} isn't one of them. Nothing was saved. Ask the operator to add workspace id ${err.organizationId} to ALLOWED_ORGANIZATION_IDS.`,
              403,
              false,
            );
          }
          log("OAuth callback failed", err);
          if (err instanceof OAuthStateError) return failed(err.message);
          return failed(err instanceof Error ? err.message : String(err), 502);
        }
        log(`installed in workspace ${inst.organizationName} (${inst.organizationId})`);
        return send(
          200,
          page(
            "Installed",
            `<p>@TinyFish is installed in <b>${escapeHtml(inst.organizationName)}</b>. Assign a bug to it or mention it in a comment.</p><p><a href="https://linear.app">Back to Linear</a></p>`,
          ),
          "text/html; charset=utf-8",
        );
      }

      if (req.method === "POST" && url.pathname === "/webhook") {
        // Everything that can be refused without the body is refused before reading it.
        const signature = req.headers["linear-signature"];
        if (typeof signature !== "string" || !SIGNATURE_FORMAT.test(signature)) {
          log("rejected webhook: missing or malformed Linear-Signature");
          return refuse(401, "invalid signature\n");
        }
        const declared = Number(req.headers["content-length"]);
        if (declared > MAX_BODY) {
          log(`rejected webhook: Content-Length ${declared} is over the ${MAX_BODY}-byte limit`);
          return refuse(413, "payload too large\n");
        }
        let raw: Buffer;
        try {
          raw = await readBody(req, MAX_BODY, bodyTimeoutMs);
        } catch (err) {
          if (!(err instanceof EarlyResponse)) throw err;
          log(`rejected webhook: ${err.message}`);
          return refuse(err.status, err.status === 413 ? "payload too large\n" : `${err.message}\n`);
        }
        const check = verifyLinearWebhook(raw, req.headers["linear-signature"] as string | undefined, deps.webhookSecret);
        if (!check.ok && check.stale) {
          log(`dropped a correctly signed but old webhook (${check.reason}); probably a Linear retry`);
          return send(200, "stale, ignored\n");
        }
        if (!check.ok) {
          const hint = check.reason === "signature mismatch" ? ". Re-copy the Webhook signing secret from the Linear app into LINEAR_WEBHOOK_SECRET and restart" : "";
          log(`rejected webhook: ${check.reason}${hint}`);
          return send(401, "invalid signature\n");
        }
        const delivery = req.headers["linear-delivery"] as string | undefined;
        if (delivery && seenDeliveries.has(delivery)) return send(200, "duplicate\n");
        if (delivery) seenDeliveries.add(delivery);
        if (seenDeliveries.size > 5000) seenDeliveries.clear();

        const payload = check.payload;
        const org: string | undefined = typeof payload?.organizationId === "string" ? payload.organizationId : undefined;
        if (!deps.oauth.isAllowed(org)) {
          log(`ignoring webhook ${payload?.type}/${payload?.action} from workspace ${org ?? "(none)"}: not in ALLOWED_ORGANIZATION_IDS`);
          return send(200, "ignored\n");
        }

        // Linear wants a 200 within 5 s; the actual work runs after the response.
        send(200, "ok\n");
        if (payload.type === "AgentSessionEvent") {
          setImmediate(() => deps.onAgentSessionEvent(payload).catch((e) => log("agent session handler crashed", e)));
        } else if (payload.type === "OAuthApp" && payload.action === "revoked") {
          if (!org || (deps.clientId && payload.oauthClientId && payload.oauthClientId !== deps.clientId)) {
            log(`ignoring OAuthApp/revoked for client ${payload.oauthClientId} in workspace ${org}`);
          } else if (deps.onOAuthRevoked) {
            setImmediate(() => deps.onOAuthRevoked!(org).catch((e) => log("uninstall handler crashed", e)));
          }
        } else {
          log(`ignoring webhook ${payload.type}/${payload.action}`);
        }
        return;
      }

      send(404, "not found\n");
    } catch (err) {
      log("request failed", err);
      if (!res.headersSent) send(500, `error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  });
}
