import { ReproAgent } from "./agent.js";
import type { Config } from "./config.js";
import { SdkAgentLinear } from "./linear.js";
import { LiveBoards } from "./live.js";
import { LinearOAuth, TokenStore } from "./oauth.js";
import { createApp } from "./server.js";
import { LATE_START_GRACE_MS } from "./run.js";
import { logError } from "./text.js";
import { Semaphore, TINYFISH_BASE, TinyFishClient } from "./tinyfish.js";

/**
 * How long shutdown waits for cancels and the "server restarted" notices before exiting. A bit over
 * LATE_START_GRACE_MS, so a run started just before the signal can still report in and be cancelled,
 * and under the 20 s RAILWAY_DEPLOYMENT_DRAINING_SECONDS the README recommends.
 */
export const SHUTDOWN_GRACE_MS = LATE_START_GRACE_MS + 1500;

export function start(config: Config) {
  const oauth = new LinearOAuth(
    {
      clientId: config.linearClientId,
      clientSecret: config.linearClientSecret,
      redirectUri: `${config.publicUrl}/oauth/callback`,
      allowedOrganizationIds: config.allowedOrganizationIds,
    },
    new TokenStore(config.tokenStorePath),
  );
  const boards = new LiveBoards();
  const agent = new ReproAgent({
    tinyfish: new TinyFishClient(config.tinyfishApiKey, fetch, config.tinyfishBaseUrl ?? TINYFISH_BASE),
    semaphore: new Semaphore(config.tinyfishConcurrency),
    defaultCountries: config.defaultCountries,
    live: { boards, baseUrl: config.publicUrl },
  });

  const server = createApp({
    webhookSecret: config.linearWebhookSecret,
    oauth,
    clientId: config.linearClientId,
    live: boards,
    onOAuthRevoked: async (org) => {
      const hadTokens = await oauth.forget(org);
      const sessions = await agent.dropOrganization(org);
      console.log(`uninstalled from workspace ${org}: ${hadTokens ? "tokens deleted" : "no tokens were stored"}, ${sessions} session(s) dropped`);
    },
    onAgentSessionEvent: async (payload) => {
      const org: string = payload.organizationId;
      if (!(await oauth.isInstalled(org))) {
        // No token means no way to reply, so the session stays silent in Linear. Say what to do here.
        console.error(
          `Got an agent session for workspace ${org}, but the app isn't installed there (no token in ${config.tokenStorePath}). ` +
            `Open ${config.publicUrl}/oauth/authorize while logged into that workspace, then mention @TinyFish again.`,
        );
        return;
      }
      await agent.handle(
        payload,
        new SdkAgentLinear(
          () => oauth.accessToken(org),
          (rejected) => oauth.forceRefresh(org, rejected),
        ),
      );
    },
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") console.error(`Port ${config.port} is in use. Stop the other process or set PORT to a free port.`);
    else logError("server error", err);
    process.exit(1);
  });

  server.listen(config.port, () => {
    console.log(`listening on :${config.port}`);
    console.log(`install:  ${config.publicUrl}/oauth/authorize`);
    console.log(`webhook:  ${config.publicUrl}/webhook`);
    console.log(`callback: ${config.publicUrl}/oauth/callback`);
    console.log(
      config.allowedOrganizationIds?.length
        ? `serving workspaces: ${config.allowedOrganizationIds.join(", ")}`
        : "serving any workspace that installs the app (set ALLOWED_ORGANIZATION_IDS to limit it)",
    );
  });

  // Ctrl-C, Railway redeploys and `tsx watch` reloads: cancel paid runs and tell Linear before exiting.
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(`${signal}: cancelling TinyFish runs in flight...`);
    server.close();
    const n = await Promise.race([agent.shutdown(), new Promise<number>((r) => setTimeout(() => r(-1), SHUTDOWN_GRACE_MS))]);
    console.log(n < 0 ? "gave up waiting for cancels" : `interrupted ${n} session(s)`);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
