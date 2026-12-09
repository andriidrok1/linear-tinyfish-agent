// Review 5: SIGTERM from the platform has to reach node, or graceful shutdown never runs.
// Railway (Railpack) runs the start command in a shell; `sh -c "node ..."` under dash keeps the
// shell as the parent and SIGTERM stops there. `exec` replaces the shell with node.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { SHUTDOWN_GRACE_MS } from "../src/main.js";
import { LATE_START_GRACE_MS } from "../src/run.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(join(root, p), "utf8");

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

describe("start command and shutdown", () => {
  it("npm start and the Railway start command exec node", () => {
    expect(JSON.parse(read("package.json")).scripts.start).toBe("exec node dist/index.js");
    expect(JSON.parse(read("railway.json")).deploy.startCommand).toBe("exec node dist/index.js");
    expect(read("README.md")).toContain("exec node dist/index.js");
    expect(read("README.md")).toContain("RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20");
  });

  it("shutdown waits just over the late-start grace and under Railway's 20 s draining", () => {
    expect(SHUTDOWN_GRACE_MS).toBeGreaterThan(LATE_START_GRACE_MS);
    expect(SHUTDOWN_GRACE_MS).toBeLessThan(20_000);
  });

  it(
    "SIGTERM sent to the process the start command launched reaches node and runs the shutdown path",
    async () => {
      // The Railway start command, with dist/index.js swapped for the TypeScript source so the test
      // doesn't depend on a fresh build. Everything else (sh -c, exec) is as deployed.
      const startCommand: string = JSON.parse(read("railway.json")).deploy.startCommand;
      const loader = pathToFileURL(join(root, "node_modules/tsx/dist/loader.mjs")).href;
      const command = startCommand.replace("node dist/index.js", `node --import ${loader} ${join(root, "src/index.ts")}`);
      expect(command).toMatch(/^exec node --import /);

      const port = await freePort();
      const cwd = await mkdtemp(join(tmpdir(), "tf-start-")); // no .env here
      const child = spawn("/bin/sh", ["-c", command], {
        cwd,
        detached: true, // own process group, so cleanup can't touch anything else
        env: {
          PATH: process.env.PATH,
          PORT: String(port),
          PUBLIC_URL: `http://localhost:${port}`,
          LINEAR_CLIENT_ID: "cid",
          LINEAR_CLIENT_SECRET: "secret",
          LINEAR_WEBHOOK_SECRET: "whsec",
          TINYFISH_API_KEY: "tf-test",
          TINYFISH_BASE_URL: "http://127.0.0.1:9",
          TOKEN_STORE_PATH: join(cwd, "tokens.json"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
      try {
        for (let i = 0; i < 200 && !out.includes("listening on"); i++) await new Promise((r) => setTimeout(r, 50));
        expect(out).toContain(`listening on :${port}`);
        // The shell exec'd: the pid we started is node itself.
        const argv = readFileSync(`/proc/${child.pid}/cmdline`, "utf8").split("\0");
        expect(argv[0]).toMatch(/(^|\/)node$/);

        child.kill("SIGTERM");
        const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 10_000))]);
        expect(code).toBe(0);
        expect(out).toContain("SIGTERM: cancelling TinyFish runs in flight...");
        expect(out).toContain("interrupted 0 session(s)");
      } finally {
        if (child.exitCode === null) {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
    },
    30_000,
  );
});
