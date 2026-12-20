/**
 * mcp-server/src/main.smoke.test.ts
 *
 * Smoke-adjacent test for main.ts's fail-closed inbound-auth guard (TSM-2.6):
 * the module throws at top level — before createApp/Bun.serve ever run — if
 * SHIPWRIGHT_MCP_SERVER_TOKEN is unset (see main.ts:27-32).
 *
 * This can't be exercised via an in-process `import("./main.ts")` the way
 * index.smoke.test.ts exercises createApp():
 *   - The guard runs at module top level, so importing main.ts with the
 *     token unset would throw during the shared test process's own import
 *     graph, and importing it WITH the token set would actually call
 *     Bun.serve() and bind a real port inside the test process.
 *   - Exercising the "unset" case requires mutating process.env, which the
 *     repo's isolation hard rule forbids doing to the shared test process
 *     (no global.* overrides — leaked/mutated globals break sibling suites).
 *
 * So this test spawns mcp-server's entry point as a real child process with
 * SHIPWRIGHT_MCP_SERVER_TOKEN explicitly absent from its env, and asserts the
 * process refuses to start: non-zero exit code, fail-closed message on stderr.
 * The upstream start-check wiring (exit 78 / exit 1) is spawned the same way.
 */

import { describe, expect, it } from "bun:test";

const MCP_SERVER_DIR = new URL("..", import.meta.url).pathname;

describe("mcp-server main.ts fail-closed auth guard", () => {
  it("refuses to start (throws, non-zero exit) when SHIPWRIGHT_MCP_SERVER_TOKEN is unset", async () => {
    // Bun.spawn omits env keys whose value is `undefined`, so this makes the
    // child process see SHIPWRIGHT_MCP_SERVER_TOKEN as genuinely unset —
    // without mutating this (parent) test process's own process.env.
    const env: Record<string, string | undefined> = {
      ...process.env,
      SHIPWRIGHT_MCP_SERVER_TOKEN: undefined,
      SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: undefined,
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: undefined,
    };

    const proc = Bun.spawn(["bun", "run", "src/main.ts"], {
      cwd: MCP_SERVER_DIR,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(
      "mcp-server refuses to start without inbound auth configured.",
    );
  }, 10_000);
});

// Upstream config + start check wiring: a ConfigError exits 78, any other
// start-check failure exits 1, and neither echoes a credential.
describe("mcp-server main.ts upstream start check", () => {
  const TS_TOKEN = "ts-secret-token-main";
  const M_KEY = "metrics-secret-key-main";

  async function run(upstreamEnv: Record<string, string | undefined>) {
    const env: Record<string, string | undefined> = {
      ...process.env,
      SHIPWRIGHT_MCP_SERVER_TOKEN: "inbound-token",
      SHIPWRIGHT_TASK_STORE_URL: undefined,
      SHIPWRIGHT_TASK_STORE_TOKEN: undefined,
      SHIPWRIGHT_METRICS_URL: undefined,
      SHIPWRIGHT_METRICS_API_KEY: undefined,
      PORT: "0",
      ...upstreamEnv,
    };
    const proc = Bun.spawn(["bun", "run", "src/main.ts"], {
      cwd: MCP_SERVER_DIR,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stderr };
  }

  it("exits 78 naming the missing task-store variable", async () => {
    const { exitCode, stderr } = await run({
      SHIPWRIGHT_TASK_STORE_TOKEN: TS_TOKEN,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_TASK_STORE_URL");
    expect(stderr).not.toContain(TS_TOKEN);
  }, 10_000);

  it("exits 78 when only one metrics variable is set", async () => {
    const { exitCode, stderr } = await run({
      SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:1",
      SHIPWRIGHT_TASK_STORE_TOKEN: TS_TOKEN,
      SHIPWRIGHT_METRICS_API_KEY: M_KEY,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_METRICS_URL");
    expect(stderr).not.toContain(M_KEY);
  }, 10_000);

  it("exits 1 when an upstream is unreachable", async () => {
    // Bind then release a port so nothing is listening on it.
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    probe.stop(true);
    const { exitCode, stderr } = await run({
      SHIPWRIGHT_TASK_STORE_URL: `http://127.0.0.1:${port}`,
      SHIPWRIGHT_TASK_STORE_TOKEN: TS_TOKEN,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("task-store");
    expect(stderr).not.toContain(TS_TOKEN);
  }, 10_000);
});
