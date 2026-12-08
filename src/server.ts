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
      if (req.method === "GET" && url.pathname === "/") {
        return send(200, "TinyFish repro agent for Linear. Install it at /oauth/authorize\n");
      }

      if (req.method === "GET" && url.pathname === "/oauth/authorize") {
        res.writeHead(302, { Location: deps.oauth.authorizeUrl() });
        return res.end();
      }

      if (req.method === "GET" && url.pathname === "/oauth/callback") {
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (error || !code || !state) return send(400, `OAuth failed: ${error ?? "missing code or state"}\n`);
        let inst;
        try {
          inst = await deps.oauth.handleCallback(code, state);
        } catch (err) {
          log("OAuth callback failed", err);
          return send(400, `OAuth failed: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        log(`installed in workspace ${inst.organizationName} (${inst.organizationId})`);
        return send(
          200,
          `<!doctype html><title>Installed</title><p>@TinyFish is installed in <b>${escapeHtml(inst.organizationName)}</b>. Assign a bug to it or mention it in a comment.</p>`,
          "text/html; charset=utf-8",
        );
      }

      if (req.method === "POST" && url.pathname === "/webhook") {
        const raw = await readBody(req);
        const check = verifyLinearWebhook(raw, req.headers["linear-signature"] as string | undefined, deps.webhookSecret);
        if (!check.ok) {
          log(`rejected webhook: ${check.reason}`);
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
