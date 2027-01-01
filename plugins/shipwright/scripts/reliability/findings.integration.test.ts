import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderSets } from "./collect.ts";
import { fingerprintFor, runFindings } from "./findings.ts";
import type { DataProvider } from "./provider.ts";

const FIXTURE = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "signals.json"), "utf8"),
);
const NOW = Date.parse("2026-01-02T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const CONFIG = "services:\n  - storefront-api\n  - worker-*\n";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const emptyResult = () => ({
  outcome: "no_op",
  metrics: { new: 0, regressed: 0, unchanged: 0, resolved: 0 },
  machineState: { projectRepoMap: {} },
  findings: [] as Record<string, unknown>[],
});

function workspace(config: string | null = CONFIG) {
  const dir = mkdtempSync(join(tmpdir(), "reliability-"));
  dirs.push(dir);
  if (config !== null) {
    mkdirSync(join(dir, ".shipwright"));
    writeFileSync(join(dir, ".shipwright", "reliability.yml"), config);
  }
  return dir;
}

function source<T>(items: T[], truncated = false): DataProvider<T>[] {
  return [{ name: "fixture", read: async () => ({ items, truncated }) }];
}

const providers = (
  over: Partial<typeof FIXTURE> = {},
  truncated = false,
): ProviderSets => {
  const data = { ...FIXTURE, ...over };
  return {
    metrics: source(data.metrics, truncated),
    events: source(data.events, truncated),
    logs: source(data.logs, truncated),
  } as ProviderSets;
};

async function run(
  opts: {
    dir?: string;
    prior?: unknown[];
    providers?: ProviderSets;
    now?: number;
    raw?: string;
    env?: Record<string, string>;
    fetchFn?: typeof fetch;
  } = {},
) {
  const dir = opts.dir ?? workspace();
  const resultPath = join(dir, "result.json");
  const priorPath = join(dir, "prior.json");
  const before = opts.raw ?? JSON.stringify(emptyResult());
  writeFileSync(resultPath, before);
  writeFileSync(priorPath, JSON.stringify(opts.prior ?? []));
  const out = await runFindings(
    [
      "--repo",
      "acme/storefront",
      "--prior",
      priorPath,
      "--result",
      resultPath,
      "--dir",
      dir,
    ],
    {
      env: opts.env ?? {},
      fetchFn: opts.fetchFn,
      providers: opts.providers ?? providers(),
      now: () => opts.now ?? NOW,
    },
  );
  const after = readFileSync(resultPath, "utf8");
  return { ...out, before, after, result: JSON.parse(after) };
}

type Finding = {
  fingerprint: string;
  status: string;
  taskId?: string | null;
  detail: Record<string, unknown>;
};

const VOLUME = fingerprintFor("volume_utilization", "storefront-api");
const EVICTION = fingerprintFor("eviction_count", "worker-mailer");

describe("reliability findings", () => {
  it("files one finding each for an eviction and a full volume, once", async () => {
    const first = await run();
    expect(first.code).toBe(0);
    const findings = first.result.findings as Finding[];
    expect(findings.map((f) => f.fingerprint).sort()).toEqual(
      [EVICTION, VOLUME].sort(),
    );
    expect(findings.every((f) => f.status === "open")).toBe(true);
    expect(first.result.metrics.new).toBe(2);
    expect(first.result.outcome).toBe("ok");
    expect(findings.find((f) => f.fingerprint === VOLUME)?.detail).toEqual({
      kind: "reliability",
      signal: "volume_utilization",
      service: "storefront-api",
      title: "storefront-api: volume_utilization over threshold",
      culprit: "storefront-api",
      repo: "acme/storefront",
      value: 1,
      threshold: 0.85,
      count: 1,
      userCount: 0,
      firstSeen: "2026-01-02T10:00:00.000Z",
      lastSeen: "2026-01-02T10:00:00.000Z",
    });

    const second = await run({
      prior: findings.map((f) => ({ ...f, taskId: `error-${f.fingerprint}` })),
      now: NOW + 24 * HOUR,
    });
    const again = second.result.findings as Finding[];
    expect(again.map((f) => f.fingerprint).sort()).toEqual(
      [EVICTION, VOLUME].sort(),
    );
    expect(again.some((f) => "taskId" in f)).toBe(false);
    expect(second.result.metrics).toMatchObject({ new: 0, unchanged: 2 });
    expect(second.result.outcome).toBe("no_op");
  });

  it("keeps the first firstSeen on a later run", async () => {
    const prior = [
      {
        fingerprint: VOLUME,
        status: "open",
        detail: { firstSeen: "2025-12-01T00:00:00.000Z" },
      },
    ];
    const { result } = await run({ prior });
    const volume = (result.findings as Finding[]).find(
      (f) => f.fingerprint === VOLUME,
    );
    expect(volume?.detail.firstSeen).toBe("2025-12-01T00:00:00.000Z");
  });

  it("carries no raw log or event text", async () => {
    const dir = workspace(`${CONFIG}thresholds:\n  error_count: 1\n`);
    const out = await run({ dir });
    expect(out.result.findings).toHaveLength(3);
    const everything = out.after + out.stdout + out.stderr;
    for (const secret of [
      "sk-made-up-000",
      "someone@example.com",
      "hunter2-made-up",
      "login failed",
      "evicted;",
      "aaaabbbbccccddddeeeeffff00001111",
    ])
      expect(everything).not.toContain(secret);
  });

  it("does not copy an unreadable timestamp or an unsafe service name", async () => {
    const { result, after } = await run({
      dir: workspace('services:\n  - "*"\n'),
      providers: providers({
        metrics: [],
        logs: [],
        events: [
          {
            service: "api $(secret)",
            reason: "Evicted",
            message: "x",
            timestamp: "not a date: hunter2",
          },
        ],
      }),
    });
    expect(after).not.toContain("$(");
    expect(after).not.toContain("hunter2");
    expect(result.findings[0].detail.service).toBe("api-secret-");
    expect(result.findings[0].detail.lastSeen).toBe(
      new Date(NOW).toISOString(),
    );
    expect(result.findings[0].fingerprint).toMatch(/^[a-z0-9_-]+$/);
  });

  it("keeps services apart so task dedup by id prefix cannot collide", () => {
    const api = fingerprintFor("error_count", "api");
    const worker = fingerprintFor("error_count", "api-worker");
    expect(api).toMatch(/^reliability-error_count-api-[0-9a-f]{8}$/);
    expect(worker.startsWith(`${api}-`)).toBe(false);
    expect(fingerprintFor("error_count", "a.b")).not.toBe(
      fingerprintFor("error_count", "a-b"),
    );
  });

  it("fires at each default threshold and not below it", async () => {
    const at = "2026-01-02T10:00:00Z";
    const metric = (service: string, name: string, value: number) => ({
      service,
      metric: name,
      value,
      timestamp: at,
    });
    const events = (
      service: string,
      reason: string,
      n: number,
      message = "m",
    ) =>
      Array.from({ length: n }, () => ({
        service,
        reason,
        message,
        timestamp: at,
      }));
    const logs = (service: string, severity: string, n: number) =>
      Array.from({ length: n }, () => ({
        service,
        severity,
        message: "m",
        timestamp: at,
      }));
    const { result } = await run({
      dir: workspace('services:\n  - "*"\n'),
      providers: providers({
        metrics: [
          metric("a", "restart_count", 3),
          metric("b", "restart_count", 2),
          metric("a", "memory_limit_utilization", 0.9),
          metric("b", "memory_limit_utilization", 0.89),
          metric("b", "volume_utilization", 0.84),
          metric("a", "unknown_metric", 1000),
        ],
        events: [
          ...events("a", "OOMKilling", 1),
          ...events("c", "OOMKilled", 1),
          ...events("a", "Unhealthy", 5, "Liveness probe failed: timeout"),
          ...events("b", "Unhealthy", 4, "Liveness probe failed: timeout"),
        ],
        logs: [
          ...logs("a", "error", 5),
          ...logs("a", "FATAL", 5),
          ...logs("b", "error", 9),
          ...logs("b", "warn", 20),
        ],
      }),
    });
    expect(
      (result.findings as Finding[])
        .map((f) => `${f.detail.service} ${f.detail.signal} ${f.detail.count}`)
        .sort(),
    ).toEqual([
      "a error_count 10",
      "a memory_limit_utilization 1",
      "a oom_kill_count 1",
      "a restart_count 1",
      "a unhealthy_count 5",
      "c oom_kill_count 1",
    ]);
  });

  describe("unhealthy_count", () => {
    const unhealthy = (message: string, n: number) =>
      Array.from({ length: n }, () => ({
        service: "storefront-api",
        reason: "Unhealthy",
        message,
        timestamp: "2026-01-02T10:00:00Z",
      }));
    const only = (events: ReturnType<typeof unhealthy>) =>
      run({ providers: providers({ metrics: [], logs: [], events }) });
    const LIVENESS = "Liveness probe failed: HTTP probe failed with 500";

    it.each([
      ["at", 5],
      ["over", 8],
    ])("counts failed liveness probes %s the threshold", async (_, n) => {
      const { result, after } = await only(unhealthy(LIVENESS, n));
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0].detail).toMatchObject({
        signal: "unhealthy_count",
        value: n,
        count: n,
      });
      expect(after).not.toContain("probe");
    });

    it("counts a liveness failure the cluster combined with others", async () => {
      const { result } = await only(
        unhealthy(`(combined from similar events): ${LIVENESS}`, 5),
      );
      expect(result.findings).toHaveLength(1);
    });

    it.each([
      ["readiness", "Readiness probe failed: connection refused"],
      ["startup", "Startup probe failed: connection refused"],
      ["unrecognised", "Container is unhealthy"],
      ["empty", ""],
      ["quoted", "Readiness probe failed: Liveness probe failed: no"],
    ])("ignores %s messages at and over the threshold", async (_, message) => {
      for (const n of [5, 50]) {
        const out = await only(unhealthy(message, n));
        expect(out.result.findings).toEqual([]);
        expect(out.after).toBe(out.before);
      }
    });

    it("leaves other probe failures out of the value and count", async () => {
      const others = [
        ...unhealthy("Readiness probe failed: refused", 20),
        ...unhealthy("Startup probe failed: refused", 20),
      ];
      const under = await only([...unhealthy(LIVENESS, 4), ...others]);
      expect(under.result.findings).toEqual([]);
      const at = await only([...unhealthy(LIVENESS, 5), ...others]);
      expect(at.result.findings[0].detail).toMatchObject({
        value: 5,
        count: 5,
      });
    });
  });

  it("applies per-repo thresholds and warns about an unknown name", async () => {
    const dir = workspace(
      `${CONFIG}thresholds:\n  volume_utilization: 2\n  eviction_count: 2\n  disk_full: 1\n`,
    );
    const out = await run({ dir });
    expect(out.result.findings).toEqual([]);
    expect(out.after).toBe(out.before);
    expect(out.stderr).toContain("unknown threshold: disk_full");
  });

  describe("prior findings no longer firing", () => {
    const quiet = () => providers({ metrics: [], events: [] });
    const open = (extra: Record<string, unknown> = {}) => [
      {
        fingerprint: VOLUME,
        status: "open",
        detail: { signal: "volume_utilization", service: "storefront-api" },
        ...extra,
      },
    ];
    const healthy = () =>
      providers({
        events: [],
        metrics: [
          {
            service: "storefront-api",
            metric: "volume_utilization",
            value: 0.2,
            timestamp: "2026-01-02T10:00:00Z",
          },
        ],
      });

    it("resolves one with no task when its data kind was read", async () => {
      const { result } = await run({ prior: open(), providers: healthy() });
      expect(result.findings).toEqual([
        {
          fingerprint: VOLUME,
          status: "resolved",
          detail: {
            signal: "volume_utilization",
            service: "storefront-api",
            resolvedAt: new Date(NOW).toISOString(),
          },
        },
      ]);
      expect(result.metrics.resolved).toBe(1);
      expect(result.outcome).toBe("ok");
    });

    const store = (respond: () => Response) => {
      const calls: string[] = [];
      return {
        calls,
        env: {
          SHIPWRIGHT_TASK_STORE_URL: "https://store.example",
          SHIPWRIGHT_TASK_STORE_TOKEN: "store-token",
        },
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push(`${init?.method ?? "GET"} ${String(input)}`);
          return respond();
        }) as unknown as typeof fetch,
      };
    };
    const task = (status: string) => () =>
      new Response(JSON.stringify({ status }));

    it("resolves and unlinks one whose task is cancelled or missing", async () => {
      for (const respond of [
        task("cancelled"),
        () => new Response("", { status: 404 }),
      ]) {
        const s = store(respond);
        const { result } = await run({
          prior: open({ taskId: "error-x" }),
          providers: healthy(),
          ...s,
        });
        expect(s.calls).toEqual(["GET https://store.example/tasks/error-x"]);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]).toMatchObject({
          fingerprint: VOLUME,
          status: "resolved",
          taskId: null,
          detail: { resolvedAt: new Date(NOW).toISOString() },
        });
        expect(result.metrics.resolved).toBe(1);
      }
    });

    it("leaves one whose task is live, finished or could not be read", async () => {
      const cases: [() => Response, boolean][] = [
        [task("in_progress"), false],
        [task("deployed"), false],
        [() => new Response("", { status: 500 }), true],
        [
          () => {
            throw new TypeError("hunter2");
          },
          true,
        ],
      ];
      for (const [respond, noted] of cases) {
        const out = await run({
          prior: open({ taskId: "error-x" }),
          providers: healthy(),
          ...store(respond),
        });
        expect(out.code).toBe(0);
        expect(out.after).toBe(out.before);
        expect(out.stderr.includes("task lookup failed: error-x")).toBe(noted);
        expect(out.stderr).not.toContain("hunter2");
      }
    });

    it("looks up no task while the signal fires or its data was cut", async () => {
      const s = store(task("cancelled"));
      const prior = open({ taskId: "error-x" });
      await run({ prior, providers: providers({ events: [] }), ...s });
      const cut = providers(
        { events: [], metrics: [FIXTURE.metrics[2]] },
        true,
      );
      await run({ prior, providers: cut, ...s });
      expect(s.calls).toEqual([]);
    });

    it("leaves one with a task and no store, or whose data was unread or truncated", async () => {
      const cases = [
        { prior: open({ taskId: "error-x" }), providers: healthy() },
        { prior: open(), providers: quiet() },
        {
          prior: open(),
          providers: providers(
            { events: [], metrics: [FIXTURE.metrics[2]] },
            true,
          ),
        },
      ];
      for (const c of cases) {
        const out = await run(c);
        expect(out.after).toBe(out.before);
      }
    });
  });

  describe("a resolved finding that fires again", () => {
    const resolved = (resolvedAt?: number) => [
      {
        fingerprint: VOLUME,
        status: "resolved",
        detail: {
          firstSeen: "2025-12-01T00:00:00.000Z",
          ...(resolvedAt
            ? { resolvedAt: new Date(resolvedAt).toISOString() }
            : {}),
        },
      },
    ];
    const only = () => providers({ events: [] });

    it("reopens inside the read window on data from after the fix alone", async () => {
      const resolvedAt = NOW - 5 * HOUR;
      const fingerprint = fingerprintFor("error_count", "storefront-api");
      const prior = [
        {
          fingerprint,
          status: "resolved",
          detail: { resolvedAt: new Date(resolvedAt).toISOString() },
        },
      ];
      const logs = (n: number, at: number) =>
        Array.from({ length: n }, () => ({
          service: "storefront-api",
          severity: "error",
          message: "m",
          timestamp: new Date(at).toISOString(),
        }));
      const read = (after: number) =>
        providers({
          metrics: [],
          events: [],
          logs: [
            ...logs(20, resolvedAt),
            ...logs(after, resolvedAt + HOUR),
            { ...logs(1, NOW)[0], timestamp: "unreadable" },
          ],
        });

      const below = await run({ prior, providers: read(9) });
      expect(below.after).toBe(below.before);

      const { result } = await run({ prior, providers: read(10) });
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({
        fingerprint,
        status: "open",
        taskId: null,
        detail: { value: 10, count: 10 },
      });
      expect(result.metrics.regressed).toBe(1);
    });

    it("stays resolved on data from before the fix", async () => {
      const out = await run({
        prior: resolved(NOW - HOUR),
        providers: only(),
      });
      expect(out.after).toBe(out.before);
    });

    it("reopens after it, or with no resolvedAt, with no task link", async () => {
      for (const prior of [resolved(NOW - 24 * HOUR), resolved()]) {
        const { result } = await run({ prior, providers: only() });
        expect(result.findings[0]).toMatchObject({
          fingerprint: VOLUME,
          status: "open",
          taskId: null,
        });
        expect(result.findings[0].detail.resolvedAt).toBeUndefined();
        expect(result.metrics.regressed).toBe(1);
      }
    });
  });

  it("notes a truncated read", async () => {
    const cut = await run({ providers: providers({}, true) });
    for (const kind of ["metrics", "events", "logs"])
      expect(cut.stderr).toContain(`${kind}: read truncated`);
    expect((await run()).stderr).not.toContain("truncated");
  });

  it("leaves a held or suppressed finding alone", async () => {
    for (const status of ["tracking", "suppressed"]) {
      const out = await run({
        prior: [{ fingerprint: VOLUME, status, detail: {} }],
        providers: providers({ events: [] }),
      });
      expect(out.after).toBe(out.before);
    }
  });

  it("keeps the error findings already in the result", async () => {
    const existing = {
      ...emptyResult(),
      findings: [{ fingerprint: "123", status: "open", detail: {} }],
    };
    const { result } = await run({ raw: JSON.stringify(existing) });
    expect(result.findings).toHaveLength(3);
    expect(result.findings[0]).toEqual(existing.findings[0]);
  });

  describe("leaves the result byte-identical", () => {
    const raw = `{ "outcome": "no_op",\n  "findings": [] }\n`;

    it("without reliability.yml", async () => {
      const out = await run({ dir: workspace(null), raw });
      expect(out.code).toBe(0);
      expect(out.after).toBe(raw);
    });

    it("with no configured provider", async () => {
      const out = await run({
        raw,
        providers: { metrics: [], events: [], logs: [] },
      });
      expect(out.code).toBe(0);
      expect(out.after).toBe(raw);
    });

    it("when every provider fails, reporting why", async () => {
      const out = await run({
        raw,
        providers: {
          metrics: [],
          events: [],
          logs: [
            {
              name: "fixture",
              read: async () => {
                throw new TypeError("token hunter2");
              },
            },
          ],
        },
      });
      expect(out.after).toBe(raw);
      expect(out.stderr).toContain("fixture: read failed (TypeError)");
      expect(out.stderr).not.toContain("hunter2");
    });

    it("on an invalid config, exiting non-zero without values", async () => {
      const out = await run({
        dir: workspace("services: hunter2\n"),
        raw,
      });
      expect(out.code).toBe(1);
      expect(out.after).toBe(raw);
      expect(out.stderr).toContain(".shipwright/reliability.yml");
      expect(out.stderr).not.toContain("hunter2");
    });

    it("on an unreadable input file, without quoting it", async () => {
      const dir = workspace();
      const path = join(dir, "bad.json");
      writeFileSync(path, "hunter2");
      const out = await runFindings(
        [
          "--repo",
          "acme/storefront",
          "--prior",
          path,
          "--result",
          path,
          "--dir",
          dir,
        ],
        { env: {}, providers: providers() },
      );
      expect(out.code).toBe(1);
      expect(out.stderr).not.toContain("hunter2");
      expect(readFileSync(path, "utf8")).toBe("hunter2");
    });
  });

  describe("names the provider for each kind in the printed summary", () => {
    const named = <T>(
      name: string,
      items: T[],
      reachable = true,
    ): DataProvider<T>[] => [
      { name, read: async () => ({ items, truncated: false, reachable }) },
    ];

    it("names the provider that supplied each kind", async () => {
      const out = await run({
        env: { SENTRY_AUTH_TOKEN: "token-made-up" },
        providers: {
          metrics: named("metrics-src", FIXTURE.metrics),
          events: named("events-src", FIXTURE.events),
          logs: named("logs-src", FIXTURE.logs),
        } as ProviderSets,
      });
      expect(out.code).toBe(0);
      const printed = JSON.parse(out.stdout);
      expect(printed.providers).toEqual({
        metrics: "metrics-src",
        events: "events-src",
        logs: "logs-src",
      });
      expect(printed.reliability).toEqual(out.result.metrics);
      expect(printed.reliability.new).toBe(2);
      expect(out.stdout).not.toContain("http");
      expect(out.stdout).not.toContain("token-made-up");
    });

    it("gives null for a kind no provider supplied", async () => {
      const out = await run({
        providers: {
          metrics: named("metrics-src", FIXTURE.metrics),
          events: named("events-src", [], false),
          logs: named("logs-src", FIXTURE.logs),
        } as ProviderSets,
      });
      const printed = JSON.parse(out.stdout);
      expect(printed.providers).toEqual({
        metrics: "metrics-src",
        events: null,
        logs: "logs-src",
      });
      // Only the volume finding: the eviction needs the events kind.
      expect(printed.reliability).toEqual(out.result.metrics);
      expect(printed.reliability.new).toBe(1);
    });

    it("prints the names when there are no findings", async () => {
      const out = await run({
        providers: {
          metrics: named("metrics-src", []),
          events: named("events-src", []),
          logs: named("logs-src", []),
        } as ProviderSets,
      });
      expect(out.code).toBe(0);
      expect(out.after).toBe(out.before);
      const printed = JSON.parse(out.stdout);
      expect(printed.reliability).toEqual({
        new: 0,
        regressed: 0,
        unchanged: 0,
        resolved: 0,
      });
      expect(printed.providers).toEqual({
        metrics: "metrics-src",
        events: "events-src",
        logs: "logs-src",
      });
    });

    it("prints nothing without reliability.yml or a configured provider", async () => {
      expect((await run({ dir: workspace(null) })).stdout).toBe("");
      const none = await run({
        providers: { metrics: [], events: [], logs: [] },
      });
      expect(none.stdout).toBe("");
    });
  });
});
