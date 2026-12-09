/**
 * metrics/src/server-account.smoke.test.ts
 * Boots the real server.ts entrypoint (subprocess) against a fake task-store
 * and asserts METRICS_TASK_STORE_ACCOUNT_ID reaches every task-store call that
 * names no account, and that leaving it unset reads all accounts (no param).
 */

import { afterEach, describe, expect, test } from "bun:test";

const SERVER = new URL("./server.ts", import.meta.url).pathname;
const KEY = "smoke-key";

function startFake() {
  const seen: URL[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/tasks" || url.pathname === "/prs") {
        seen.push(url);
        return Response.json({ tasks: [], prs: [], nextCursor: null });
      }
      return Response.json({});
    },
  });
  return {
    url: `http://localhost:${srv.port}`,
    seen,
    stop: () => srv.stop(true),
  };
}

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

async function bootAndRead(env: Record<string, string>) {
  const fake = startFake();
  const port = freePort();
  const proc = Bun.spawn(["bun", "run", SERVER], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: "/nonexistent",
      SHIPWRIGHT_ENV_FILE: "/nonexistent/.env",
      METRICS_API_PORT: String(port),
      METRICS_TASK_STORE_URL: fake.url,
      METRICS_ADMIN_URL: fake.url,
      METRICS_TASK_STORE_TOKEN: "store-token",
      METRICS_API_KEYS: `smoke:${KEY}:*`,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanup.push(() => proc.kill(), fake.stop);
  await waitHealthy(port);
  const r = await fetch(`http://localhost:${port}/metrics/summary?preset=7d`, {
    headers: { Authorization: `Bearer ${KEY}` },
  });
  expect(r.status).toBe(200);
  return fake.seen;
}

describe("server.ts — METRICS_TASK_STORE_ACCOUNT_ID wiring", () => {
  test("configured account is sent on task-store reads", async () => {
    const seen = await bootAndRead({ METRICS_TASK_STORE_ACCOUNT_ID: "acct-1" });
    expect(seen.length).toBeGreaterThan(0);
    for (const u of seen) {
      expect(u.searchParams.get("accountId")).toBe("acct-1");
    }
  }, 30_000);

  test("unset reads all accounts (no accountId param)", async () => {
    const seen = await bootAndRead({});
    expect(seen.length).toBeGreaterThan(0);
    for (const u of seen) expect(u.searchParams.has("accountId")).toBe(false);
  }, 30_000);
});
