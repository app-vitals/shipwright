/**
 * metrics/src/server-removed-env.smoke.test.ts
 * Boots the real server.ts entrypoint (subprocess) in task-store mode with the
 * removed METRICS_DASHBOARD_TOKEN still set, and asserts the old token is
 * refused and startup warns without printing its value.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { freePort, waitHealthy } from "./lib/test-helpers.ts";

const SERVER = new URL("./server.ts", import.meta.url).pathname;
const KEY = "smoke-key";
const OLD_TOKEN = "made-up-removed-token";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

describe("server.ts — removed METRICS_DASHBOARD_TOKEN", () => {
  test("old token → 401, API key → 200, startup warns", async () => {
    // Stands in for both the task-store and the admin service.
    const fake = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/tasks" || pathname === "/prs") {
          return Response.json({ tasks: [], prs: [], nextCursor: null });
        }
        return Response.json({});
      },
    });
    const fakeUrl = `http://localhost:${fake.port}`;
    const port = freePort();
    const proc = Bun.spawn(["bun", "run", SERVER], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: "/nonexistent",
        SHIPWRIGHT_ENV_FILE: "/nonexistent/.env",
        METRICS_API_PORT: String(port),
        METRICS_TASK_STORE_URL: fakeUrl,
        METRICS_ADMIN_URL: fakeUrl,
        METRICS_TASK_STORE_TOKEN: "store-token",
        METRICS_API_KEYS: `smoke:${KEY}:*`,
        METRICS_DASHBOARD_TOKEN: OLD_TOKEN,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanup.push(
      () => proc.kill(),
      () => fake.stop(true),
    );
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
});
