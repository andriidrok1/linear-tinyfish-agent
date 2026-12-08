import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { LinearOAuth } from "./oauth.js";
import { verifyLinearWebhook } from "./signature.js";

export interface ServerDeps {
  webhookSecret: string;
  oauth: Pick<LinearOAuth, "authorizeUrl" | "handleCallback">;
  /** Runs after the 200 is sent. Errors are logged, not returned to Linear. */
  onAgentSessionEvent: (payload: any) => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
}

const MAX_BODY = 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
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
  const log = deps.log ?? ((msg, err) => console.log(msg, err ?? ""));
  const seenDeliveries = new Set<string>();

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (process.env.LOG_REQUESTS) console.log(`${new Date().toISOString()} ${req.method} ${url.pathname}`);
    const send = (status: number, body: string, type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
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

      if (req.method === "GET" && url.pathname === "/oauth/authorize") {
        res.writeHead(302, { Location: deps.oauth.authorizeUrl() });
        return res.end();
      }

      if (req.method === "GET" && url.pathname === "/oauth/callback") {
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const failed = (message: string) =>
          send(400, page("Install failed", `<p>${escapeHtml(message)}</p>${TRY_AGAIN}`), "text/html; charset=utf-8");
        if (error || !code || !state) {
          const why = [error, url.searchParams.get("error_description")].filter(Boolean).join(": ");
          return failed(`Linear said: ${why || "missing code or state"}`);
        }
        let inst;
        try {
          inst = await deps.oauth.handleCallback(code, state);
        } catch (err) {
          log("OAuth callback failed", err);
          return failed(err instanceof Error ? err.message : String(err));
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
        const raw = await readBody(req);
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

        // Linear wants a 200 within 5 s; the actual work runs after the response.
        send(200, "ok\n");
        const payload = check.payload;
        if (payload.type === "AgentSessionEvent") {
          setImmediate(() => deps.onAgentSessionEvent(payload).catch((e) => log("agent session handler crashed", e)));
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
