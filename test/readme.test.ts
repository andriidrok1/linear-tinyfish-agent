import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("README", () => {
  const readme = read("README.md");

  it("has the demo issue verbatim from examples/", () => {
    const [first, ...rest] = read("examples/firefox-relay-premium.md").split("\n");
    expect(readme).toContain(`Title: \`${first.replace(/^#\s*/, "")}\``);
    expect(readme).toContain("```\n" + rest.join("\n").trim() + "\n```");
  });

  it("documents every env var that .env.example and the code read", () => {
    for (const name of ["PUBLIC_URL", "PORT", "LINEAR_WEBHOOK_SECRET", "TOKEN_STORE_PATH", "DEFAULT_COUNTRIES", "TINYFISH_CONCURRENCY", "LOG_REQUESTS", "TINYFISH_BASE_URL", "ALLOWED_ORGANIZATION_IDS"]) {
      expect(readme).toContain(`\`${name}\``);
      expect(read(".env.example")).toContain(name);
    }
  });

  it("states the same Node version as package.json", () => {
    expect(JSON.parse(read("package.json")).engines.node).toBe(">=22.12");
    expect(readme).toContain("Node 22.12 or newer");
  });
});
