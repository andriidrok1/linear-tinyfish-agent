import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, nodeVersionProblem } from "../src/config.js";

const base = {
  PUBLIC_URL: "https://abc.trycloudflare.com/",
  LINEAR_CLIENT_ID: "a",
  LINEAR_CLIENT_SECRET: "b",
  LINEAR_WEBHOOK_SECRET: "c",
  TINYFISH_API_KEY: "d",
};

const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env);
    return "";
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
};

describe("loadConfig", () => {
  it("reads a good environment with defaults", () => {
    expect(loadConfig(base)).toMatchObject({
      port: 3000,
      publicUrl: "https://abc.trycloudflare.com",
      tokenStorePath: "./data/tokens.json",
      defaultCountries: ["US", "DE"],
      tinyfishConcurrency: 2,
    });
    expect(loadConfig({ ...base, TOKEN_STORE_PATH: "", PORT: "", DEFAULT_COUNTRIES: "jp, gb" })).toMatchObject({
      tokenStorePath: "./data/tokens.json",
      port: 3000,
      defaultCountries: ["JP", "GB"],
    });
    expect(loadConfig({ ...base, PUBLIC_URL: "http://localhost:3000" }).publicUrl).toBe("http://localhost:3000");
  });

  it("lists every problem in one message", () => {
    const msg = problems({ PUBLIC_URL: "your-tunnel.trycloudflare.com", PORT: "abc", TINYFISH_CONCURRENCY: "two", DEFAULT_COUNTRIES: "US,BR" });
    expect(msg).toContain("PUBLIC_URL must be a full URL starting with https://");
    expect(msg).toContain('PORT must be a whole number above 0, got "abc"');
    expect(msg).toContain('TINYFISH_CONCURRENCY must be a whole number above 0, got "two"');
    expect(msg).toContain("DEFAULT_COUNTRIES has BR");
    for (const name of ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_WEBHOOK_SECRET", "TINYFISH_API_KEY"]) expect(msg).toContain(`${name} is missing`);
  });

  it("rejects http for public hosts and the .env.example placeholder", () => {
    expect(problems({ ...base, PUBLIC_URL: "http://abc.example.com" })).toContain("must start with https://");
    expect(problems({ ...base, PUBLIC_URL: "https://your-tunnel.trycloudflare.com" })).toContain("still the placeholder");
    expect(problems({ ...base, TINYFISH_CONCURRENCY: "0" })).toContain("TINYFISH_CONCURRENCY");
  });
});

describe("nodeVersionProblem", () => {
  it("accepts 22.12+ and explains anything older", () => {
    expect(nodeVersionProblem("v22.12.0")).toBeUndefined();
    expect(nodeVersionProblem("v24.1.0")).toBeUndefined();
    expect(nodeVersionProblem("v22.11.0")).toContain("needs Node 22.12 or newer");
    expect(nodeVersionProblem("v20.18.0")).toContain("you have v20.18.0");
  });
});
