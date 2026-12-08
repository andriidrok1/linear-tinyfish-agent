import { ReproAgent } from "./agent.js";
import { loadConfig } from "./config.js";
import { SdkAgentLinear } from "./linear.js";
import { LinearOAuth, TokenStore } from "./oauth.js";
import { createApp } from "./server.js";
import { Semaphore, TinyFishClient } from "./tinyfish.js";

try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the real environment (Railway etc.)
}

const config = loadConfig();
const oauth = new LinearOAuth(
  {
    clientId: config.linearClientId,
    clientSecret: config.linearClientSecret,
    redirectUri: `${config.publicUrl}/oauth/callback`,
  },
  new TokenStore(config.tokenStorePath),
);
const agent = new ReproAgent({
  tinyfish: new TinyFishClient(config.tinyfishApiKey),
  semaphore: new Semaphore(config.tinyfishConcurrency),
  defaultCountries: config.defaultCountries,
});

const app = createApp({
  webhookSecret: config.linearWebhookSecret,
  oauth,
  onAgentSessionEvent: async (payload) => {
    const org: string = payload.organizationId;
    await agent.handle(payload, new SdkAgentLinear(() => oauth.accessToken(org)));
  },
});

app.listen(config.port, () => {
  console.log(`listening on :${config.port}`);
  console.log(`install:  ${config.publicUrl}/oauth/authorize`);
  console.log(`webhook:  ${config.publicUrl}/webhook`);
  console.log(`callback: ${config.publicUrl}/oauth/callback`);
});
