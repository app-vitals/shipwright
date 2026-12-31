/**
 * metrics/src/server-sentry-logs.smoke.test.ts
 * Boots the real server.ts entrypoint (subprocess) with SENTRY_DSN pointing at
 * a local ingest and asserts its logs carry the `service` attribute.
 */

import { afterEach, expect, test } from "bun:test";
import { freePort } from "./lib/test-helpers.ts";

const SERVER = new URL("./server.ts", import.meta.url).pathname;

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

test("logs sent to Sentry carry service=metrics as an attribute", async () => {
  const { promise, resolve } =
    Promise.withResolvers<
      Array<{ attributes: Record<string, { value: unknown }> }>
    >();
  const ingest = Bun.serve({
    port: 0,
    async fetch(req) {
      // An envelope is newline-separated JSON: headers, then header/item pairs.
      const lines = (await req.text()).split("\n").filter(Boolean);
      const at = lines.findIndex((l) => JSON.parse(l).type === "log");
      if (at >= 0) resolve(JSON.parse(lines[at + 1] ?? "{}").items);
      return Response.json({});
    },
  });
  const proc = Bun.spawn(["bun", "run", SERVER], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: "/nonexistent",
      SHIPWRIGHT_ENV_FILE: "/nonexistent/.env",
      METRICS_API_PORT: String(freePort()),
      METRICS_OFFLINE: "true",
      SENTRY_DSN: `http://key@localhost:${ingest.port}/1`,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanup.push(
    () => proc.kill(),
    () => ingest.stop(true),
  );

  const logs = await promise;
  expect(logs.length).toBeGreaterThan(0);
  for (const log of logs) expect(log.attributes.service?.value).toBe("metrics");
}, 30_000);
