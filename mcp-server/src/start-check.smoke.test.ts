import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { UpstreamConfig } from "./config.ts";
import { runStartCheck, StartCheckError } from "./start-check.ts";

const TS_TOKEN = "ts-secret-token-AAA";
const M_KEY = "metrics-secret-key-BBB";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

interface FakeOpts {
  tokensStatus?: number;
  tokenReadOnly?: boolean;
  tokenListed?: boolean;
  metricsStatus?: number;
  taskStoreStatus?: number;
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function fake(opts: FakeOpts = {}) {
  const requests: { upstream: string; method: string; path: string }[] = [];
  const taskStore = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({
        upstream: "task-store",
        method: req.method,
        path: url.pathname,
      });
      if (opts.taskStoreStatus)
        // Hostile body echoing the credential back.
        return new Response(`bad ${req.headers.get("authorization")}`, {
          status: opts.taskStoreStatus,
        });
      if (url.pathname === "/tokens") {
        if (opts.tokensStatus)
          return Response.json({ error: "x" }, { status: opts.tokensStatus });
        const rows =
          opts.tokenListed === false
            ? []
            : [
                {
                  id: "t1",
                  token: sha(TS_TOKEN),
                  readOnly: opts.tokenReadOnly ?? false,
                },
              ];
        return Response.json(rows);
      }
      return Response.json({});
    },
  });
  const metrics = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({
        upstream: "metrics",
        method: req.method,
        path: url.pathname,
      });
      if (opts.metricsStatus)
        return new Response(`bad ${req.headers.get("authorization")}`, {
          status: opts.metricsStatus,
        });
      return Response.json({});
    },
  });
  servers.push(taskStore, metrics);
  const config: UpstreamConfig = {
    taskStore: {
      baseUrl: `http://127.0.0.1:${taskStore.port}`,
      token: TS_TOKEN,
    },
    metrics: { baseUrl: `http://127.0.0.1:${metrics.port}`, token: M_KEY },
  };
  return { config, requests };
}

function logger() {
  const lines: { level: string; msg: string }[] = [];
  return {
    lines,
    log: {
      info: (msg: string) => lines.push({ level: "info", msg }),
      warn: (msg: string) => lines.push({ level: "warn", msg }),
    },
  };
}

describe("runStartCheck", () => {
  test("passes against both upstreams with a read-only token, GET only, no warning", async () => {
    const { config, requests } = fake({ tokenReadOnly: true });
    const l = logger();
    await runStartCheck(config, l.log);
    expect(requests).toEqual([
      { upstream: "task-store", method: "GET", path: "/tokens" },
      { upstream: "metrics", method: "GET", path: "/metrics/summary" },
    ]);
    expect(l.lines.some((x) => x.level === "warn")).toBe(false);
  });

  test("chat: logs whether chat tools are enabled, never sends a chat request or the key", async () => {
    const { config, requests } = fake({ tokenReadOnly: true });
    const off = logger();
    await runStartCheck(config, off.log);
    expect(off.lines).toContainEqual({
      level: "info",
      msg: "SHIPWRIGHT_MCP_SERVER_ADMIN_URL and SHIPWRIGHT_MCP_SERVER_CHAT_KEY are not set; chat tools disabled",
    });
    const on = logger();
    const before = requests.length;
    await runStartCheck(
      {
        ...config,
        chat: { baseUrl: "http://127.0.0.1:1", token: "chat-key-x" },
      },
      on.log,
    );
    expect(on.lines).toContainEqual({
      level: "info",
      msg: "admin chat API configured; chat tools enabled",
    });
    expect(requests.length - before).toBe(2);
    expect(JSON.stringify(on.lines)).not.toContain("chat-key-x");
  });

  test("token not in the /tokens listing warns about the risk and does not throw", async () => {
    const { config } = fake({ tokenListed: false });
    const l = logger();
    await runStartCheck(config, l.log);
    const warns = l.lines.filter((x) => x.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("write-capable");
    expect(JSON.stringify(l.lines)).not.toContain(TS_TOKEN);
  });

  test("metrics not configured: checks task-store only, warns once, does not throw", async () => {
    const { config: full, requests } = fake({ tokenReadOnly: true });
    const config: UpstreamConfig = { taskStore: full.taskStore };
    const l = logger();
    await runStartCheck(config, l.log);
    expect(requests).toEqual([
      { upstream: "task-store", method: "GET", path: "/tokens" },
    ]);
    const warns = l.lines.filter((x) => x.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("SHIPWRIGHT_METRICS_URL");
  });

  test("write-capable token warns about the risk and does not throw", async () => {
    const { config } = fake({ tokenReadOnly: false });
    const l = logger();
    await runStartCheck(config, l.log);
    const warns = l.lines.filter((x) => x.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("write-capable");
    expect(warns[0]?.msg).toContain("read-only");
    expect(JSON.stringify(l.lines)).not.toContain(TS_TOKEN);
  });

  test("token that cannot be introspected (403) warns, does not throw", async () => {
    const { config } = fake({ tokensStatus: 403 });
    const l = logger();
    await runStartCheck(config, l.log);
    expect(l.lines.filter((x) => x.level === "warn")).toHaveLength(1);
  });

  test("failing task-store: error contains neither token", async () => {
    const { config } = fake({ taskStoreStatus: 500 });
    const err = await runStartCheck(config, logger().log).catch((e) => e);
    expect(err).toBeInstanceOf(StartCheckError);
    expect(err.message).toContain("task-store");
    for (const secret of [TS_TOKEN, M_KEY]) {
      expect(err.message).not.toContain(secret);
      expect(String(err.stack)).not.toContain(secret);
    }
  });

  test("failing metrics: error contains neither token", async () => {
    const { config } = fake({ tokenReadOnly: true, metricsStatus: 401 });
    const l = logger();
    const err = await runStartCheck(config, l.log).catch((e) => e);
    expect(err).toBeInstanceOf(StartCheckError);
    expect(err.message).toContain("metrics");
    for (const secret of [TS_TOKEN, M_KEY]) {
      expect(err.message).not.toContain(secret);
      expect(JSON.stringify(l.lines)).not.toContain(secret);
    }
  });

  test("unreachable upstream fails without leaking tokens", async () => {
    const { config } = fake();
    servers[0]?.stop(true);
    const err = await runStartCheck(config, logger().log).catch((e) => e);
    expect(err).toBeInstanceOf(StartCheckError);
    expect(err.message).not.toContain(TS_TOKEN);
  });
});
