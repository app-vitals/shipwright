/**
 * metrics/src/server-cache-ttl.smoke.test.ts
 * Boots the real server.ts entrypoint (subprocess) against a fake task-store
 * and asserts SHIPWRIGHT_METRICS_CACHE_TTL_MS reaches the provider, plus that
 * an invalid value fails startup with a clear message.
 */

import { afterEach, describe, expect, test } from "bun:test";

const SERVER = new URL("./server.ts", import.meta.url).pathname;
const KEY = "smoke-key";

interface Fake {
  url: string;
  taskRequests: () => number;
  stop: () => void;
}

function startFake(): Fake {
  let taskReqs = 0;
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/tasks") taskReqs++;
      if (path === "/tasks" || path === "/prs") {
        return Response.json({ tasks: [], prs: [], nextCursor: null });
      }
      return Response.json({});
    },
  });
  return {
    url: `http://localhost:${srv.port}`,
    taskRequests: () => taskReqs,
    stop: () => srv.stop(true),
  };
}

function boot(env: Record<string, string>, fakeUrl: string, port: number) {
  return Bun.spawn(["bun", "run", SERVER], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: "/nonexistent",
      SHIPWRIGHT_ENV_FILE: "/nonexistent/.env",
      METRICS_API_PORT: String(port),
      METRICS_TASK_STORE_URL: fakeUrl,
      METRICS_ADMIN_URL: fakeUrl,
      METRICS_API_KEYS: `smoke:${KEY}:*`,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitHealthy(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://localhost:${port}/health`);
      if (r.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not become healthy");
}

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

async function summary(port: number) {
  const r = await fetch(
    `http://localhost:${port}/metrics/summary?preset=7d`,
    { headers: { Authorization: `Bearer ${KEY}` } },
  );
  expect(r.status).toBe(200);
  await r.json();
}

describe("server.ts — SHIPWRIGHT_METRICS_CACHE_TTL_MS wiring", () => {
  test("TTL=0 reaches the provider: sequential reads refetch", async () => {
    const fake = startFake();
    const port = freePort();
    const proc = boot({ SHIPWRIGHT_METRICS_CACHE_TTL_MS: "0" }, fake.url, port);
    cleanup.push(() => proc.kill(), fake.stop);
    await waitHealthy(port);
    await summary(port);
    const afterFirst = fake.taskRequests();
    expect(afterFirst).toBeGreaterThan(0);
    await summary(port);
    expect(fake.taskRequests()).toBe(afterFirst * 2);
  }, 30_000);

  test("default TTL (60000) retains: second read does not refetch", async () => {
    const fake = startFake();
    const port = freePort();
    const proc = boot({}, fake.url, port);
    cleanup.push(() => proc.kill(), fake.stop);
    await waitHealthy(port);
    await summary(port);
    const afterFirst = fake.taskRequests();
    await summary(port);
    expect(fake.taskRequests()).toBe(afterFirst);
  }, 30_000);

  test("invalid value fails startup with a clear message", async () => {
    const fake = startFake();
    cleanup.push(fake.stop);
    const proc = boot(
      { SHIPWRIGHT_METRICS_CACHE_TTL_MS: "banana" },
      fake.url,
      freePort(),
    );
    const code = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(code).not.toBe(0);
    expect(stderr).toContain("SHIPWRIGHT_METRICS_CACHE_TTL_MS");
  }, 30_000);
});
