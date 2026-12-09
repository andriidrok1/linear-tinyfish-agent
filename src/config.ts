import { SUPPORTED_COUNTRIES } from "./parse.js";

export interface Config {
  port: number;
  publicUrl: string;
  linearClientId: string;
  linearClientSecret: string;
  linearWebhookSecret: string;
  tinyfishApiKey: string;
  tinyfishBaseUrl?: string;
  tokenStorePath: string;
  defaultCountries: string[];
  tinyfishConcurrency: number;
  /** Linear workspace ids this server serves. Undefined: any workspace that installs it. */
  allowedOrganizationIds?: string[];
}

/** A bad environment. The message lists every problem at once and is meant to be printed as is. */
export class ConfigError extends Error {}

/** The PUBLIC_URL value in .env.example. */
const PLACEHOLDER_HOST = "your-tunnel.trycloudflare.com";

/** vitest 5 needs 22.12; the server itself uses nothing newer. */
export const MIN_NODE = [22, 12] as const;

/** A message if `version` ("v20.11.1") is too old, otherwise undefined. */
export function nodeVersionProblem(version = process.version): string | undefined {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  if (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])) return undefined;
  return `This needs Node ${MIN_NODE.join(".")} or newer, and you have ${version}. Install a newer Node (nvm install, see .nvmrc) and try again.`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const value = (name: string) => env[name]?.trim() ?? "";
  const required = (name: string): string => {
    const v = value(name);
    if (!v) problems.push(`${name} is missing.`);
    return v;
  };
  const positiveInt = (name: string, fallback: number): number => {
    const v = value(name);
    if (!v) return fallback;
    if (!/^\d+$/.test(v) || Number(v) < 1) {
      problems.push(`${name} must be a whole number above 0, got "${v}".`);
      return fallback;
    }
    return Number(v);
  };

  const publicUrl = checkPublicUrl(required("PUBLIC_URL"), problems);
  const port = positiveInt("PORT", 3000);
  if (port > 65535) problems.push(`PORT must be at most 65535, got ${port}.`);

  const countryText = value("DEFAULT_COUNTRIES") || "US,DE";
  const defaultCountries = countryText.split(/[\s,]+/).filter(Boolean).map((c) => c.toUpperCase());
  const unsupported = defaultCountries.filter((c) => !(SUPPORTED_COUNTRIES as readonly string[]).includes(c));
  if (unsupported.length) {
    problems.push(`DEFAULT_COUNTRIES has ${unsupported.join(", ")}; TinyFish proxies cover ${SUPPORTED_COUNTRIES.join(" ")}.`);
  }

  const config: Config = {
    port,
    publicUrl,
    linearClientId: required("LINEAR_CLIENT_ID"),
    linearClientSecret: required("LINEAR_CLIENT_SECRET"),
    linearWebhookSecret: required("LINEAR_WEBHOOK_SECRET"),
    tinyfishApiKey: required("TINYFISH_API_KEY"),
    tinyfishBaseUrl: value("TINYFISH_BASE_URL").replace(/\/+$/, "") || undefined,
    tokenStorePath: value("TOKEN_STORE_PATH") || "./data/tokens.json",
    defaultCountries: [...new Set(defaultCountries)],
    tinyfishConcurrency: positiveInt("TINYFISH_CONCURRENCY", 2),
    allowedOrganizationIds: orgIds(value("ALLOWED_ORGANIZATION_IDS"), problems),
  };
  if (problems.length) {
    throw new ConfigError(`The environment isn't set up yet (see .env.example and the README):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return config;
}

/** "id1, id2" -> ["id1", "id2"]; empty -> undefined. Linear workspace ids are UUIDs. */
function orgIds(raw: string, problems: string[]): string[] | undefined {
  const ids = [...new Set(raw.split(/[\s,]+/).filter(Boolean).map((id) => id.toLowerCase()))];
  const bad = ids.filter((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id));
  if (bad.length) {
    problems.push(`ALLOWED_ORGANIZATION_IDS must be Linear workspace ids (UUIDs, comma-separated), got ${bad.map((b) => `"${b}"`).join(", ")}.`);
  }
  return ids.length ? ids : undefined;
}

/** https://..., or http://localhost for trying things out. Returns the URL without a trailing slash. */
function checkPublicUrl(raw: string, problems: string[]): string {
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`PUBLIC_URL must be a full URL starting with https://, got "${raw}".`);
    return "";
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    problems.push(`PUBLIC_URL must start with https:// (Linear only calls HTTPS webhooks), got "${raw}".`);
  } else if (url.hostname === PLACEHOLDER_HOST) {
    problems.push(`PUBLIC_URL is still the placeholder from .env.example. Put the address cloudflared printed there.`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}
