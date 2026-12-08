// Startup checks that must run before anything else is loaded: Node version, .env, config.
import { ConfigError, loadConfig, nodeVersionProblem } from "./config.js";

const tooOld = nodeVersionProblem();
if (tooOld) {
  console.error(tooOld);
  process.exit(1);
}

try {
  process.loadEnvFile();
} catch (e: any) {
  // No .env file is fine (Railway etc. set real env vars). Anything else, like a typo in it, is not.
  if (e?.code !== "ENOENT") throw e;
}

let config;
try {
  config = loadConfig();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exit(1);
}

const { start } = await import("./main.js");
start(config);
