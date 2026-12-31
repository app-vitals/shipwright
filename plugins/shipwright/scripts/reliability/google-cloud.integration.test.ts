import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFor, runFindings } from "./findings.ts";
import {
  createGoogleCloudEventProvider,
  createGoogleCloudMetricProvider,
  workloadName,
} from "./google-cloud.ts";

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", `${name}.json`), "utf8");

const clock = { now: () => new Date("2026-01-02T12:00:00Z") };

interface Call {
  method: string;
  url: URL;
  auth: string | null;
  body: Record<string, unknown> | null;
}

interface Opts {
  status?: number;
  endless?: boolean;
  text?: string;
  /** The answer to the read of one event of any kind; `text` when unset. */
  anyEvent?: string;
  throws?: Error;
}

function recorded(opts: Opts = {}): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({
      method: init?.method ?? "GET",
      url,
      auth: new Headers(init?.headers).get("Authorization"),
      body,
    });
    if (opts.throws) throw opts.throws;
    if (opts.status)
      return new Response("denied secret-payload", { status: opts.status });
    if (opts.anyEvent !== undefined && body?.pageSize === 1)
      return new Response(opts.anyEvent);
    if (opts.text !== undefined) return new Response(opts.text);
    if (url.pathname.endsWith("/v2/entries:list")) {
      if (opts.endless)
        return new Response('{"nextPageToken":"again"}', { status: 200 });
      return new Response(
        fixture(
          body.pageToken === "events-2"
            ? "google-events-page2"
            : "google-events-page1",
        ),
      );
    }
    const filter = url.searchParams.get("filter") ?? "";
    if (filter.includes("restart_count"))
      return new Response(
        fixture(
          url.searchParams.get("pageToken") === "restarts-2" && !opts.endless
            ? "google-restarts-page2"
            : "google-restarts-page1",
        ),
      );
    return new Response(
      fixture(filter.includes("volume") ? "google-volume" : "google-memory"),
    );
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const metrics = (
  fetchFn: typeof fetch,
  project = "acme-prod",
  baseUrl = "http://127.0.0.1:1234/monitoring-route/",
) => createGoogleCloudMetricProvider({ fetchFn, clock, project, baseUrl });

const events = (
  fetchFn: typeof fetch,
  extra: { project?: string; logView?: string } = {},
) =>
  createGoogleCloudEventProvider({
    fetchFn,
    clock,
    project: "acme-prod",
    baseUrl: "http://127.0.0.1:1234/logging-route",
    ...extra,
  });

const watched = { services: ["storefront-*", "worker-*"] };

describe("google cloud metric provider", () => {
  it("returns one sample per watched service and metric", async () => {
    const { fetchFn } = recorded();
    const result = await metrics(fetchFn).read(watched);
    const timestamp = "2026-01-02T12:00:00Z";
    expect(result.truncated).toBe(false);
    expect(result.items).toEqual([
      // Summed over its pods and containers, across pages.
      {
        service: "storefront-api",
        metric: "restart_count",
        value: 6,
        timestamp,
      },
      // Matched by container name; the pod's workload is not watched.
      {
        service: "worker-mailer",
        metric: "restart_count",
        value: 0,
        timestamp,
      },
      {
        service: "storefront-api",
        metric: "memory_limit_utilization",
        value: 0.91,
        timestamp,
      },
      // The fullest volume of any of the StatefulSet's pods.
      {
        service: "worker-db",
        metric: "volume_utilization",
        value: 0.93,
        timestamp,
      },
    ]);
  });

  it("sends only timeSeries reads over the last 24 hours, with no credential", async () => {
    const { fetchFn, calls } = recorded();
    await metrics(fetchFn).read(watched);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(call.url.pathname).toBe(
        "/monitoring-route/v3/projects/acme-prod/timeSeries",
      );
      const q = call.url.searchParams;
      expect(q.get("interval.startTime")).toBe("2026-01-01T12:00:00.000Z");
      expect(q.get("interval.endTime")).toBe("2026-01-02T12:00:00.000Z");
      expect(q.get("aggregation.alignmentPeriod")).toBe("86400s");
      expect(q.get("view")).toBe("FULL");
    }
    expect(
      calls
        .filter((c) => !c.url.searchParams.has("pageToken"))
        .map((c) => [
          c.url.searchParams.get("filter"),
          c.url.searchParams.get("aggregation.perSeriesAligner"),
        ])
        .sort(),
    ).toEqual([
      [
        'metric.type="kubernetes.io/container/memory/limit_utilization" AND metric.labels.memory_type="non-evictable"',
        "ALIGN_MAX",
      ],
      ['metric.type="kubernetes.io/container/restart_count"', "ALIGN_DELTA"],
      ['metric.type="kubernetes.io/pod/volume/utilization"', "ALIGN_MAX"],
    ]);
  });

  it("stops after a bounded number of pages and says so", async () => {
    const { fetchFn, calls } = recorded({ endless: true });
    const result = await metrics(fetchFn).read(watched);
    expect(result.truncated).toBe(true);
    expect(
      calls.filter((c) =>
        c.url.searchParams.get("filter")?.includes("restart_count"),
      ),
    ).toHaveLength(10);
  });

  it("says so when the API reports a partial result", async () => {
    const { fetchFn } = recorded({
      text: '{"executionErrors":[{"code":14}]}',
    });
    expect((await metrics(fetchFn).read(watched)).truncated).toBe(true);
  });
});

describe("google cloud event provider", () => {
  it("returns eviction, out-of-memory and failed liveness probe events of watched services", async () => {
    const { fetchFn } = recorded();
    const result = await events(fetchFn).read(watched);
    expect(result.truncated).toBe(false);
    // The node OOM kill names no pod, and billing is not watched.
    expect(result.items).toEqual([
      {
        service: "storefront-api",
        reason: "Evicted",
        message: "The node was low on resource: memory.",
        timestamp: "2026-01-02T11:00:00Z",
      },
      {
        service: "worker-mailer",
        reason: "Unhealthy",
        message: "Liveness probe failed: connection refused",
        timestamp: "2026-01-02T09:00:00Z",
      },
      {
        service: "worker-images",
        reason: "OOMKilled",
        message: "Container was OOM killed",
        timestamp: "2026-01-02T08:00:00Z",
      },
    ]);
  });

  it("reads the events log only, newest first, never container logs", async () => {
    const { fetchFn, calls } = recorded();
    await events(fetchFn).read(watched);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.auth).toBeNull();
      expect(call.url.href).toBe(
        "http://127.0.0.1:1234/logging-route/v2/entries:list",
      );
      expect(call.body?.resourceNames).toEqual(["projects/acme-prod"]);
      expect(call.body?.orderBy).toBe("timestamp desc");
      expect(call.body?.pageSize).toBe(1000);
      // Every clause is ANDed, so nothing outside this log can match.
      expect(call.body?.filter).toBe(
        'logName="projects/acme-prod/logs/events" AND timestamp>="2026-01-01T12:00:00.000Z" AND (jsonPayload.reason=("Evicted" OR "OOMKilling" OR "OOMKilled") OR (jsonPayload.reason="Unhealthy" AND jsonPayload.message:"Liveness probe failed"))',
      );
    }
    expect(calls[1]?.body?.pageToken).toBe("events-2");
  });

  it("reads through a log view when one is named", async () => {
    const logView =
      "projects/acme-logs/locations/global/buckets/_Default/views/cluster-events";
    const { fetchFn, calls } = recorded();
    await events(fetchFn, { logView }).read(watched);
    expect(calls[0]?.body?.resourceNames).toEqual([logView]);
    expect(calls[0]?.body?.filter).toStartWith(
      'logName="projects/acme-prod/logs/events" AND ',
    );
  });

  it("reads one event of any kind, from the same log, when none matched", async () => {
    const logView =
      "projects/acme-logs/locations/global/buckets/_Default/views/cluster-events";
    for (const [any, reachable] of [
      [
        '{"entries":[{"jsonPayload":{"reason":"Pulled"}}],"nextPageToken":"n"}',
        true,
      ],
      ["{}", false],
    ] as const) {
      const { fetchFn, calls } = recorded({ text: "{}", anyEvent: any });
      const result = await events(fetchFn, { logView }).read(watched);
      expect(result).toEqual({ items: [], truncated: false, reachable });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.body).toEqual({
        resourceNames: [logView],
        filter:
          'logName="projects/acme-prod/logs/events" AND timestamp>="2026-01-01T12:00:00.000Z"',
        orderBy: "timestamp desc",
        pageSize: 1,
      });
    }
  });

  it("needs no second read when only other services had events", async () => {
    const { fetchFn, calls } = recorded();
    const result = await events(fetchFn).read({ services: ["absent"] });
    expect(result).toEqual({ items: [], truncated: false, reachable: true });
    expect(calls).toHaveLength(2);
  });

  it("bounds empty pages that keep offering a next token", async () => {
    const { fetchFn, calls } = recorded({ endless: true });
    const result = await events(fetchFn).read(watched);
    expect(result).toEqual({ items: [], truncated: true });
    expect(calls).toHaveLength(10);
  });
});

describe("google cloud providers", () => {
  const error = (read: Promise<unknown>) =>
    read.then(
      () => {
        throw new Error("expected a failure");
      },
      (e: Error) => [e.name, e.message],
    );

  it("fails with the operation and status only", async () => {
    const { fetchFn } = recorded({ status: 403 });
    expect(await error(metrics(fetchFn).read(watched))).toEqual([
      "ProviderError",
      "Google Cloud restart_count read failed: HTTP 403",
    ]);
    expect(await error(events(fetchFn).read(watched))).toEqual([
      "ProviderError",
      "Google Cloud events read failed: HTTP 403",
    ]);
  });

  it("keeps no detail of a transport or parse failure", async () => {
    const down = recorded({ throws: new TypeError("secret-payload") });
    expect(await error(events(down.fetchFn).read(watched))).toEqual([
      "ProviderError",
      "Google Cloud events read failed (TypeError)",
    ]);
    const garbled = recorded({ text: "secret-payload" });
    expect(await error(events(garbled.fetchFn).read(watched))).toEqual([
      "ProviderError",
      "Google Cloud events read failed (SyntaxError)",
    ]);
  });

  it("rejects a malformed project id or log view before any request", async () => {
    const { fetchFn, calls } = recorded();
    for (const project of ['acme" OR "', "acme/../other", "Acme-Prod"]) {
      expect(await error(metrics(fetchFn, project).read(watched))).toEqual([
        "ProviderError",
        "GOOGLE_CLOUD_PROJECT is not a project id",
      ]);
      expect(await error(events(fetchFn, { project }).read(watched))).toEqual([
        "ProviderError",
        "GOOGLE_CLOUD_PROJECT is not a project id",
      ]);
    }
    expect(
      await error(events(fetchFn, { logView: "cluster-events" }).read(watched)),
    ).toEqual([
      "ProviderError",
      "GOOGLE_LOG_VIEW is not a log view resource name",
    ]);
    expect(calls).toEqual([]);
  });

  it("makes no request when nothing is watched", async () => {
    const { fetchFn, calls } = recorded();
    const empty = { items: [], truncated: false };
    expect(await metrics(fetchFn).read({ services: [] })).toEqual(empty);
    expect(await events(fetchFn).read({ services: [] })).toEqual(empty);
    expect(calls).toEqual([]);
  });

  it("does not take another workload's pods as a wildcard match", async () => {
    const { fetchFn } = recorded();
    // "billing-*" matches billing's pod names, but not the workload "billing".
    const result = await events(fetchFn).read({ services: ["billing-*"] });
    expect(result.items).toEqual([]);
  });

  it("matches a full pod name that is watched exactly", async () => {
    const { fetchFn } = recorded();
    const result = await metrics(fetchFn).read({ services: ["worker-db-1"] });
    expect(result.items.map((s) => [s.service, s.value])).toEqual([
      ["worker-db-1", 0.4],
    ]);
  });
});

describe("workloadName", () => {
  it.each([
    ["storefront-api-7d9f8b6c5d-x2x4z", "storefront-api"],
    ["worker-2-849d5c7b6-m4n5p", "worker-2"],
    ["worker-db-0", "worker-db"],
    ["node-agent-bx7kq", "node-agent"],
    ["nightly-report-29456780-k7m2p", "nightly-report"],
    // Not generated suffixes.
    ["worker-mailer", "worker-mailer"],
    ["storefront-nginx", "storefront-nginx"],
    ["worker", "worker"],
  ])("%s -> %s", (pod, workload) => {
    expect(workloadName(pod)).toBe(workload);
  });
});

/** The findings recorded from one event page holding `n` of each message. */
function findingsFrom(messages: string[], n: number) {
  const entries = messages.flatMap((message) =>
    Array.from({ length: n }, () => ({
      timestamp: "2026-01-02T10:00:00Z",
      jsonPayload: {
        reason: "Unhealthy",
        message,
        involvedObject: { kind: "Pod", name: "storefront-api" },
      },
    })),
  );
  return findingsOf({ text: JSON.stringify({ entries }) });
}

/** The findings recorded from the given event responses. */
async function findingsOf(opts: Opts, priorFindings: unknown[] = []) {
  const { fetchFn } = recorded(opts);
  const dir = mkdtempSync(join(tmpdir(), "reliability-gc-"));
  try {
    mkdirSync(join(dir, ".shipwright"));
    writeFileSync(
      join(dir, ".shipwright", "reliability.yml"),
      "services:\n  - storefront-api\n",
    );
    const prior = join(dir, "prior.json");
    const result = join(dir, "result.json");
    writeFileSync(prior, JSON.stringify(priorFindings));
    writeFileSync(result, '{"metrics":{},"findings":[]}');
    await runFindings(
      [
        "--repo",
        "acme/storefront",
        "--prior",
        prior,
        "--result",
        result,
        "--dir",
        dir,
      ],
      {
        env: {},
        now: () => clock.now().getTime(),
        providers: { metrics: [], events: [events(fetchFn)], logs: [] },
      },
    );
    return JSON.parse(readFileSync(result, "utf8")).findings;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("google cloud events counted as unhealthy", () => {
  const LIVENESS = "Liveness probe failed: HTTP probe failed with 500";
  const OTHERS = [
    "Readiness probe failed: connection refused",
    "Startup probe failed: connection refused",
    "Container is unhealthy",
  ];

  it.each([5, 8])("counts only the %i liveness failures", async (n) => {
    const findings = await findingsFrom([LIVENESS, ...OTHERS], n);
    expect(findings).toHaveLength(1);
    expect(findings[0].detail).toMatchObject({
      signal: "unhealthy_count",
      count: n,
    });
  });

  it.each([5, 8])("records nothing for %i of each other message", async (n) => {
    expect(await findingsFrom(OTHERS, n)).toEqual([]);
  });
});

describe("open event findings after an empty google cloud read", () => {
  const prior = ["unhealthy_count", "eviction_count", "oom_kill_count"].map(
    (signal) => ({
      fingerprint: fingerprintFor(signal, "storefront-api"),
      status: "open",
      detail: { signal, service: "storefront-api" },
    }),
  );

  it("resolves them when the events log holds other events", async () => {
    const findings = await findingsOf(
      { text: "{}", anyEvent: '{"entries":[{}]}' },
      prior,
    );
    expect(findings).toEqual(
      prior.map((p) => ({
        ...p,
        status: "resolved",
        detail: { ...p.detail, resolvedAt: clock.now().toISOString() },
      })),
    );
  });

  it("leaves them open when the events log is empty, cut short or unread", async () => {
    for (const opts of [
      { text: "{}" },
      { endless: true },
      { status: 403 },
      { text: "{}", anyEvent: "not json" },
    ])
      expect(await findingsOf(opts, prior)).toEqual([]);
  });
});
