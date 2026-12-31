import { describe, expect, it } from "bun:test";
import { collect, defaultProviders, type ProviderSets } from "./collect.ts";
import {
  type LogEntry,
  type LogProvider,
  ProviderError,
  watches,
} from "./provider.ts";

const entry: LogEntry = {
  service: "worker-a",
  timestamp: "2026-01-02T10:00:00Z",
  severity: "error",
  message: "boom",
};

function fake(
  name: string,
  outcome: LogEntry[] | Error,
  calls: string[] = [],
): LogProvider {
  return {
    name,
    async read() {
      calls.push(name);
      if (outcome instanceof Error) throw outcome;
      return { items: outcome, truncated: false };
    },
  };
}

const sets = (logs: LogProvider[]): ProviderSets => ({
  metrics: [],
  events: [],
  logs,
});

const config = { services: ["worker-*"], thresholds: {} };

describe("collect", () => {
  it("tries providers in order and uses the first with data", async () => {
    const calls: string[] = [];
    const report = await collect(
      config,
      sets([
        fake("empty", [], calls),
        fake("full", [entry], calls),
        fake("unused", [entry], calls),
      ]),
    );
    expect(calls).toEqual(["empty", "full"]);
    expect(report.logs).toEqual({
      provider: "full",
      items: [entry],
      truncated: false,
      skipped: [{ provider: "empty", reason: "no data" }],
    });
  });

  it("uses a provider that shows it has no data for the services", async () => {
    const calls: string[] = [];
    const quiet: LogProvider = {
      name: "quiet",
      read: async () => ({ items: [], truncated: false, reachable: true }),
    };
    const report = await collect(
      config,
      sets([fake("empty", [], calls), quiet, fake("unused", [entry], calls)]),
    );
    expect(calls).toEqual(["empty"]);
    expect(report.logs).toEqual({
      provider: "quiet",
      items: [],
      truncated: false,
      skipped: [{ provider: "empty", reason: "no data" }],
    });
    expect(report.unavailable).not.toContain("logs");
  });

  it("skips and reports an unavailable data kind", async () => {
    const report = await collect(config, sets([fake("full", [entry])]));
    expect(report.metrics).toEqual({
      provider: null,
      items: [],
      truncated: false,
      skipped: [],
    });
    expect(report.unavailable).toEqual(["metrics", "events"]);
  });

  it("falls through a failing provider without leaking its message", async () => {
    const report = await collect(
      config,
      sets([
        fake("leaky", new TypeError("bad header Bearer secret-token")),
        fake("denied", new ProviderError("logs fetch failed: HTTP 403")),
      ]),
    );
    expect(report.logs.skipped).toEqual([
      { provider: "leaky", reason: "read failed (TypeError)" },
      { provider: "denied", reason: "logs fetch failed: HTTP 403" },
    ]);
    expect(report.unavailable).toEqual(["metrics", "events", "logs"]);
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });
});

describe("defaultProviders", () => {
  it("lists Sentry first for logs when its credentials are set", () => {
    const got = defaultProviders({ SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" });
    expect(got.logs.map((p) => p.name)).toEqual(["sentry"]);
    expect(got.metrics).toEqual([]);
    expect(got.events).toEqual([]);
  });

  it("lists nothing without credentials", () => {
    expect(defaultProviders({ SENTRY_ORG: "o" }).logs).toEqual([]);
    expect(defaultProviders({ SENTRY_AUTH_TOKEN: "t" }).logs).toEqual([]);
  });
});

describe("defaultProviders for Google Cloud", () => {
  const project = { GOOGLE_CLOUD_PROJECT: "acme-prod" };

  it("lists a kind only when the project and its base URL are set", () => {
    const names = (env: Record<string, string>) => {
      const got = defaultProviders(env);
      return [got.metrics.map((p) => p.name), got.events.map((p) => p.name)];
    };
    const monitoring = { GOOGLE_MONITORING_BASE_URL: "http://127.0.0.1:1/m" };
    const logging = { GOOGLE_LOGGING_BASE_URL: "http://127.0.0.1:1/l" };
    expect(names({ ...project, ...monitoring, ...logging })).toEqual([
      ["google-cloud"],
      ["google-cloud"],
    ]);
    expect(names({ ...project, ...monitoring })).toEqual([
      ["google-cloud"],
      [],
    ]);
    expect(names({ ...project, ...logging })).toEqual([[], ["google-cloud"]]);
    expect(names(project)).toEqual([[], []]);
    expect(names({ ...monitoring, ...logging })).toEqual([[], []]);
  });

  it("reads events through GOOGLE_LOG_VIEW when it is set", async () => {
    const logView =
      "projects/acme-prod/locations/global/buckets/_Default/views/cluster-events";
    const bodies: { resourceNames: string[] }[] = [];
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }) as unknown as typeof fetch;
    const { events } = defaultProviders(
      {
        ...project,
        GOOGLE_LOGGING_BASE_URL: "http://127.0.0.1:1/l",
        GOOGLE_LOG_VIEW: logView,
      },
      fetchFn,
    );
    await events[0]?.read(config);
    expect(bodies.map((b) => b.resourceNames)).toEqual([[logView], [logView]]);
  });

  it("reports metrics and events unavailable with no configuration", async () => {
    const report = await collect(config, defaultProviders({}));
    expect(report.unavailable).toEqual(["metrics", "events", "logs"]);
    expect(report.metrics.skipped).toEqual([]);
    expect(report.events.skipped).toEqual([]);
  });
});

describe("watches", () => {
  it("matches whole names, with * as the only wildcard", () => {
    expect(watches(["api"], "api")).toBe(true);
    expect(watches(["api"], "api-two")).toBe(false);
    expect(watches(["api-*"], "api-two")).toBe(true);
    expect(watches(["a.i"], "api")).toBe(false);
    expect(watches(["*-worker"], "mail-worker")).toBe(true);
    expect(watches([], "api")).toBe(false);
  });
});
