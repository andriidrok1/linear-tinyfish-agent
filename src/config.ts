import { parseCountries } from "./parse.js";

export interface Config {
  port: number;
  publicUrl: string;
  linearClientId: string;
  linearClientSecret: string;
  linearWebhookSecret: string;
  tinyfishApiKey: string;
  tokenStorePath: string;
  defaultCountries: string[];
  tinyfishConcurrency: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing required env var ${name} (see .env.example)`);
    return value;
  };
  const defaults = parseCountries(env.DEFAULT_COUNTRIES ?? "US,DE");
  return {
    port: Number(env.PORT ?? 3000),
    publicUrl: required("PUBLIC_URL").replace(/\/+$/, ""),
    linearClientId: required("LINEAR_CLIENT_ID"),
    linearClientSecret: required("LINEAR_CLIENT_SECRET"),
    linearWebhookSecret: required("LINEAR_WEBHOOK_SECRET"),
    tinyfishApiKey: required("TINYFISH_API_KEY"),
    tokenStorePath: env.TOKEN_STORE_PATH ?? "./data/tokens.json",
    defaultCountries: defaults.length ? defaults : ["US", "DE"],
    tinyfishConcurrency: Math.max(1, Number(env.TINYFISH_CONCURRENCY ?? 2)),
  };
}
