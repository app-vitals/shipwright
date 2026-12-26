/**
 * metrics/src/server-removed-env.smoke.test.ts
 * Boots the real server.ts entrypoint (subprocess) with the removed
 * METRICS_DASHBOARD_TOKEN still set, in both provider modes, and asserts the
 * old token is refused and startup warns without printing its value.
 */

import { afterEach, describe, expect, test } from "bun:test";

const SERVER = new URL("./server.ts", import.meta.url).pathname;
const KEY = "smoke-key";
const OLD_TOKEN = "made-up-removed-token";

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

async function waitHealthy(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not become healthy");
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

/** Stands in for both the task-store and the admin service. */
function startFake(): string {
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/tasks" || pathname === "/prs") {
        return Response.json({ tasks: [], prs: [], nextCursor: null });
      }
      return Response.json({});
    },
  });
  cleanup.push(() => srv.stop(true));
  return `http://localhost:${srv.port}`;
}

const MODES: Record<string, () => Record<string, string>> = {
  offline: () => ({ METRICS_OFFLINE: "true" }),
  taskstore: () => {
    const url = startFake();
    return {
      METRICS_TASK_STORE_URL: url,
      METRICS_ADMIN_URL: url,
      METRICS_TASK_STORE_TOKEN: "store-token",
    };
  },
};

describe("server.ts — removed METRICS_DASHBOARD_TOKEN", () => {
  for (const [mode, modeEnv] of Object.entries(MODES)) {
    test(`${mode} mode: old token → 401, startup warns`, async () => {
      const port = freePort();
      const proc = Bun.spawn(["bun", "run", SERVER], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: "/nonexistent",
          SHIPWRIGHT_ENV_FILE: "/nonexistent/.env",
          METRICS_API_PORT: String(port),
          METRICS_API_KEYS: `smoke:${KEY}:*`,
          METRICS_DASHBOARD_TOKEN: OLD_TOKEN,
          ...modeEnv(),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      cleanup.push(() => proc.kill());
      await waitHealthy(port);

      const get = (token: string) =>
        fetch(`http://localhost:${port}/metrics/summary?preset=7d`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      expect((await get(OLD_TOKEN)).status).toBe(401);
      expect((await get(KEY)).status).toBe(200);

      proc.kill();
      const output =
        (await new Response(proc.stdout).text()) +
        (await new Response(proc.stderr).text());
      expect(output).toContain("METRICS_API_KEYS");
      expect(output).not.toContain(OLD_TOKEN);
    }, 30_000);
  }
});
