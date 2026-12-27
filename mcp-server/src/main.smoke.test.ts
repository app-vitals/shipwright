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
import {
  deriveSigningKey,
  SIGNING_KEY_VAR,
  signRefreshToken,
} from "./oauth/index.ts";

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

  it("exits 78 when chat is only partly configured, naming the missing variable", async () => {
    const CHAT_KEY = "chat-secret-key-main";
    const { exitCode, stderr } = await run({
      SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:1",
      SHIPWRIGHT_TASK_STORE_TOKEN: TS_TOKEN,
      SHIPWRIGHT_MCP_SERVER_ADMIN_URL: undefined,
      SHIPWRIGHT_MCP_SERVER_CHAT_KEY: CHAT_KEY,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_MCP_SERVER_ADMIN_URL");
    expect(stderr).not.toContain(CHAT_KEY);
  }, 10_000);

  it("exits 78 naming the chat file size variable when it is out of range", async () => {
    const { exitCode, stderr } = await run({
      SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:1",
      SHIPWRIGHT_TASK_STORE_TOKEN: TS_TOKEN,
      SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES: "10485761",
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES");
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

// OAuth registration wiring: a set-but-invalid signing key or extra redirect
// list exits 78 naming the variable (never the value); a valid key reaches
// createApp so POST /mcp/oauth/register answers instead of 503. The upstream
// start check runs first, so a stub task-store answers GET /tokens.
describe("mcp-server main.ts OAuth registration wiring", () => {
  const SIGNING_KEY = "oauth-signing-key-fixture-0123456789abcdef";
  const EXTRA_URI = "https://extra.example/cb";

  function spawnMain(
    taskStoreUrl: string,
    oauthEnv: Record<string, string | undefined>,
  ) {
    const env: Record<string, string | undefined> = {
      ...process.env,
      SHIPWRIGHT_MCP_SERVER_TOKEN: "inbound-token",
      SHIPWRIGHT_TASK_STORE_URL: taskStoreUrl,
      SHIPWRIGHT_TASK_STORE_TOKEN: "ts-token-oauth",
      SHIPWRIGHT_METRICS_URL: undefined,
      SHIPWRIGHT_METRICS_API_KEY: undefined,
      // OAuth needs the public URL alongside the signing key (auth-config.ts).
      SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: "https://mcp.example.com",
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: undefined,
      SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS: undefined,
      SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN: undefined,
      SHIPWRIGHT_ADMIN_ALLOWED_EMAILS: "admin@example.test",
      PORT: "0",
      ...oauthEnv,
    };
    return Bun.spawn(["bun", "run", "src/main.ts"], {
      cwd: MCP_SERVER_DIR,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  async function withTaskStore<T>(fn: (url: string) => Promise<T>) {
    const stub = Bun.serve({ port: 0, fetch: () => Response.json([]) });
    try {
      return await fn(`http://127.0.0.1:${stub.port}`);
    } finally {
      stub.stop(true);
    }
  }

  async function exitOf(oauthEnv: Record<string, string | undefined>) {
    return withTaskStore(async (url) => {
      const proc = spawnMain(url, oauthEnv);
      const [exitCode, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stderr };
    });
  }

  it("exits 78 naming SHIPWRIGHT_MCP_SERVER_SIGNING_KEY when it is too short", async () => {
    const shortKey = "short-signing-key-xyz";
    const { exitCode, stderr } = await exitOf({
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: shortKey,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_MCP_SERVER_SIGNING_KEY");
    expect(stderr).not.toContain(shortKey);
  }, 10_000);

  it("exits 78 naming SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS when an entry is invalid", async () => {
    const badUri = "http://insecure-redirect.example/cb";
    const { exitCode, stderr } = await exitOf({
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: SIGNING_KEY,
      SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS: badUri,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS");
    expect(stderr).not.toContain(badUri);
    expect(stderr).not.toContain(SIGNING_KEY);
  }, 10_000);

  it("exits 78 naming SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN when it is neither true nor false", async () => {
    const bad = "maybe-later";
    const { exitCode, stderr } = await exitOf({
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: SIGNING_KEY,
      SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN: bad,
    });
    expect(exitCode).toBe(78);
    expect(stderr).toContain("SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN");
    expect(stderr).not.toContain(bad);
    expect(stderr).not.toContain(SIGNING_KEY);
  }, 10_000);

  it("exits 78 naming SHIPWRIGHT_ADMIN_ALLOWED_EMAILS when OAuth is on and the list is unset or empty", async () => {
    for (const value of [undefined, "", " , "]) {
      const { exitCode, stderr } = await exitOf({
        SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: SIGNING_KEY,
        SHIPWRIGHT_ADMIN_ALLOWED_EMAILS: value,
      });
      expect(exitCode).toBe(78);
      expect(stderr).toContain("SHIPWRIGHT_ADMIN_ALLOWED_EMAILS");
      expect(stderr).not.toContain(SIGNING_KEY);
    }
  }, 20_000);

  // Spawn main, wait for it to listen, run fn against its bound port.
  async function withListening<T>(
    oauthEnv: Record<string, string | undefined>,
    fn: (port: string) => Promise<T>,
  ): Promise<T> {
    return withTaskStore(async (url) => {
      const proc = spawnMain(url, oauthEnv);
      try {
        // Read stdout until main.ts logs the bound port.
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let out = "";
        let port: string | undefined;
        while (!port) {
          const { value, done } = await reader.read();
          if (done) throw new Error(`main.ts exited before listening: ${out}`);
          out += decoder.decode(value);
          port = /listening on http:\/\/localhost:(\d+)/.exec(out)?.[1];
        }
        reader.releaseLock();
        return await fn(port);
      } finally {
        proc.kill();
        await proc.exited;
      }
    });
  }

  // POST /mcp/oauth/register against a spawned main, return status.
  async function registerStatus(
    oauthEnv: Record<string, string | undefined>,
  ): Promise<number> {
    return withListening(oauthEnv, async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [EXTRA_URI] }),
      });
      return res.status;
    });
  }

  it("enables registration with the configured extra URIs when the key is valid", async () => {
    const status = await registerStatus({
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: SIGNING_KEY,
      SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS: EXTRA_URI,
    });
    expect(status).toBe(201);
  }, 10_000);

  // main.ts must hand the parsed SHIPWRIGHT_ADMIN_ALLOWED_EMAILS to the token
  // handler: without it the handler falls back to [] and refuses every refresh.
  it("checks token refresh against SHIPWRIGHT_ADMIN_ALLOWED_EMAILS", async () => {
    const key = deriveSigningKey({ [SIGNING_KEY_VAR]: SIGNING_KEY });
    const refreshFor = (email: string) =>
      signRefreshToken(key, {
        aud: "https://mcp.example.com/mcp",
        sub: "u1",
        email,
        admin: true,
      });
    const results = await withListening(
      { SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: SIGNING_KEY },
      async (port) => {
        const refresh = (email: string) =>
          fetch(`http://127.0.0.1:${port}/mcp/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshFor(email),
            }).toString(),
          });
        const allowed = await refresh("admin@example.test");
        const other = await refresh("other@example.test");
        return {
          allowed: allowed.status,
          other: other.status,
          otherBody: (await other.json()) as { error?: string },
        };
      },
    );
    expect(results.allowed).toBe(200);
    expect(results.other).toBe(400);
    expect(results.otherBody.error).toBe("invalid_grant");
  }, 10_000);

  // The default for existing chart deployments: the optional signing key (and
  // its public URL pair) is absent, so main must still start on the service
  // token and answer registration with 503 rather than crash-loop.
  it("starts and answers 503 on registration when the signing key is unset", async () => {
    const status = await registerStatus({
      SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: undefined,
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: undefined,
      SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS: EXTRA_URI,
    });
    expect(status).toBe(503);
  }, 10_000);
});
