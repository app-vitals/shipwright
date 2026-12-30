/**
 * Integration test: hold, return and quiet close across the scan and the quiet
 * close, on recorded Sentry and Datadog responses. The provider and the task
 * store share one injected fetch.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectProvider } from "./provider.ts";
import { QUIET_CLOSE_CAP, runQuietClose } from "./quiet-close.ts";
import { type PriorFinding, scanRepo } from "./repo-filter.ts";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8"));

const DAY = 24 * 60 * 60 * 1000;
const STORE = "http://store.test";

interface Task {
  id: string;
  status: string;
  metadata?: unknown;
}

interface World {
  findings: PriorFinding[];
  tasks?: Task[];
  /** Ids whose provider resolve call fails. */
  failResolve?: string[];
  failListing?: boolean;
  failTasks?: boolean;
  /** Task ids whose single-task lookup fails. */
  failLookup?: string[];
  failStoreWrite?: boolean;
}

/** Fake task store plus provider endpoints, serving the given recorded issues. */
function world(provider: "sentry" | "datadog", w: World, issues?: unknown[]) {
  const resolved: string[] = [];
  const posted: Array<Record<string, unknown>> = [];
  const sentryIssues = issues ?? [
    ...fixture("sentry-issues-page1.json"),
    ...fixture("sentry-issues-page2.json"),
  ];
  const dd = fixture("datadog-search-page.json");

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.origin === STORE) {
      if (url.pathname === "/patrol-findings") {
        return Response.json({
          findings: w.findings.filter(
            (f) => f.status === url.searchParams.get("status"),
          ),
          nextCursor: null,
        });
      }
      if (url.pathname === "/patrol-findings/batch") {
        if (w.failStoreWrite) return new Response("no", { status: 500 });
        posted.push(...JSON.parse(String(init?.body)).findings);
        return Response.json({ findings: [] });
      }
      if (w.failTasks) return new Response("no", { status: 500 });
      if (url.pathname === "/tasks") {
        const statuses = (url.searchParams.get("status") ?? "").split(",");
        return Response.json({
          tasks: (w.tasks ?? []).filter((t) => statuses.includes(t.status)),
          nextCursor: null,
        });
      }
      const id = decodeURIComponent(url.pathname.slice("/tasks/".length));
      if (w.failLookup?.includes(id))
        return new Response("no", { status: 500 });
      const task = (w.tasks ?? []).find((t) => t.id === id);
      return task
        ? Response.json(task)
        : new Response("missing", { status: 404 });
    }
    if (method === "PUT") {
      const id = url.pathname
        .split("/")
        .filter(Boolean)
        .at(provider === "sentry" ? -1 : -2) as string;
      if (w.failResolve?.includes(id))
        return new Response("no", { status: 500 });
      resolved.push(id);
      return Response.json({ status: "resolved" });
    }
    if (w.failListing) return new Response("no", { status: 500 });
    if (provider === "sentry") return Response.json(sentryIssues);
    const state = JSON.parse(String(init?.body)).data.attributes.states[0];
    const keep = new Set(
      dd.included
        .filter(
          (i: { attributes: { state: string } }) =>
            i.attributes.state === state,
        )
        .map((i: { id: string }) => i.id),
    );
    return Response.json({
      data: dd.data.filter((d: { id: string }) => keep.has(d.id)),
      included: dd.included.filter((i: { id: string }) => keep.has(i.id)),
    });
  }) as unknown as typeof fetch;

  const env =
    provider === "sentry"
      ? { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" }
      : { DD_API_KEY: "k", DD_APP_KEY: "a" };
  const errorProvider = selectProvider(env, fetchFn);
  if (!errorProvider) throw new Error("no provider");

  const close = (now: number, dryRun = false, cap?: number) =>
    runQuietClose(
      {
        provider: errorProvider,
        cronId: "error-patrol",
        repo: "acme/api",
        dryRun,
        cap,
        now: () => now,
      },
      { baseUrl: STORE, token: "tok", fetchFn },
    );

  return { provider: errorProvider, close, resolved, posted };
}

const open = (
  fingerprint: string,
  over: Partial<PriorFinding> = {},
): PriorFinding => ({ fingerprint, status: "open", detail: {}, ...over });

describe("Sentry: hold, return, quiet close", () => {
  const MAP = { api: "acme/api", web: "acme/web", mystery: null };
  const scanAt = (at: string, prior: PriorFinding[], issues?: unknown[]) =>
    scanRepo(world("sentry", { findings: [] }, issues).provider, {
      repo: "acme/api",
      projectRepoMap: MAP,
      prior,
      now: () => Date.parse(at),
    });

  it("holds a single burst and opens it once seen a day later", async () => {
    const first = await scanAt("2026-11-27T12:00:00Z", []);
    expect(first.findings.map((f) => [f.fingerprint, f.status])).toEqual([
      ["1001", "open"],
      ["1003", "tracking"],
    ]);
    expect(first.metrics).toMatchObject({ new: 1, held: 1 });

    const again = fixture("sentry-issues-page2.json");
    again[0].lastSeen = "2026-11-27T11:00:00Z";
    again[0].count = "9";
    const second = await scanAt("2026-11-27T12:00:00Z", first.findings, again);
    const f = second.findings.find((x) => x.fingerprint === "1003");
    expect(f?.status).toBe("open");
    expect(f?.detail.openedReason).toBe("seen_again");
  });

  it("opens a returned error right away", async () => {
    const r = await scanAt("2026-11-27T12:00:00Z", [
      open("1003", { status: "resolved" }),
    ]);
    const f = r.findings.find((x) => x.fingerprint === "1003");
    expect(f?.status).toBe("open");
    expect(f?.detail.openedReason).toBe("returned");
  });

  const later = Date.parse("2026-11-27T09:00:00Z") + 14 * DAY;

  it("resolves a quiet error and records it as went quiet", async () => {
    const w = world("sentry", {
      findings: [
        open("1001", { detail: { title: "boom" } }),
        open("1003", { status: "tracking" }),
      ],
    });
    const r = await w.close(later);
    expect(w.resolved.sort()).toEqual(["1001", "1003"]);
    expect(r.closed.sort()).toEqual(["1001", "1003"]);
    expect(w.posted.find((f) => f.fingerprint === "1001")).toMatchObject({
      status: "resolved",
      detail: {
        title: "boom",
        closedAs: "went_quiet",
        closedAt: new Date(later).toISOString(),
      },
    });
  });

  it("never closes an error still receiving events, or one not listed", async () => {
    const w = world("sentry", { findings: [open("1001"), open("0999")] });
    const r = await w.close(later - 1);
    expect(r.closed).toEqual([]);
    expect(w.resolved).toEqual([]);
    expect(w.posted).toEqual([]);
    await w.close(later + 100 * DAY);
    expect(w.resolved).toEqual(["1001"]);
  });

  for (const status of [
    "pending",
    "blocked",
    "in_progress",
    "pr_open",
    "approved",
    "merged",
    "released",
    "deployed",
    "done",
  ]) {
    it(`leaves an error with a ${status} task, linked or by id`, async () => {
      const linked = world("sentry", {
        findings: [open("1001", { taskId: "fix-by-hand" })],
        tasks: [{ id: "fix-by-hand", status }],
      });
      expect((await linked.close(later)).closed).toEqual([]);
      const byId = world("sentry", {
        findings: [open("1001")],
        tasks: [{ id: "error-1001", status }],
      });
      expect((await byId.close(later)).closed).toEqual([]);
      expect([...linked.resolved, ...byId.resolved]).toEqual([]);
    });
  }

  it("leaves a confirmed cluster member of an active task", async () => {
    const w = world("sentry", {
      findings: [open("1003", { taskId: "error-1003" })],
      tasks: [
        { id: "error-1003", status: "cancelled" },
        {
          id: "error-1001",
          status: "pending",
          metadata: { errorPatrol: { memberIssueIds: ["1001", "1003"] } },
        },
      ],
    });
    expect((await w.close(later)).closed).toEqual([]);
  });

  it("closes when the only task is cancelled or gone", async () => {
    const w = world("sentry", {
      findings: [
        open("1001", { taskId: "error-1001" }),
        open("1003", { taskId: "error-gone" }),
      ],
      tasks: [{ id: "error-1001", status: "cancelled" }],
    });
    expect((await w.close(later)).closed.sort()).toEqual(["1001", "1003"]);
    // The dead link is cleared: error-fix files a returned error only without one.
    expect(w.posted.map((f) => f.taskId)).toEqual([null, null]);
  });

  it("leaves the record open when the provider call fails", async () => {
    const w = world("sentry", {
      findings: [open("1001"), open("1003")],
      failResolve: ["1001"],
    });
    const r = await w.close(later);
    expect(r.closed).toEqual(["1003"]);
    expect(r.failed).toEqual(["1001"]);
    expect(w.posted.map((f) => f.fingerprint)).toEqual(["1003"]);
  });

  it("leaves an error whose linked task cannot be read, and carries on", async () => {
    const w = world("sentry", {
      findings: [open("1001", { taskId: "t-1" }), open("1003")],
      failLookup: ["t-1"],
    });
    expect((await w.close(later)).closed).toEqual(["1003"]);
  });

  it("reports a close the store could not record", async () => {
    const w = world("sentry", {
      findings: [open("1001")],
      failStoreWrite: true,
    });
    const r = await w.close(later);
    expect(r.closed).toEqual(["1001"]);
    expect(r.unrecorded).toEqual(["1001"]);
  });

  it("closes nothing when the listing or a task lookup fails", async () => {
    const listing = world("sentry", {
      findings: [open("1001")],
      failListing: true,
    });
    await expect(listing.close(later)).rejects.toThrow("HTTP 500");
    const tasks = world("sentry", {
      findings: [open("1001")],
      failTasks: true,
    });
    await expect(tasks.close(later)).rejects.toThrow("HTTP 500");
    expect([...listing.resolved, ...tasks.resolved]).toEqual([]);
  });

  it("--dry-run lists what would close and changes nothing", async () => {
    const w = world("sentry", { findings: [open("1001")] });
    const r = await w.close(later, true);
    expect(r.wouldClose).toEqual(["1001"]);
    expect(r.closed).toEqual([]);
    expect(w.resolved).toEqual([]);
    expect(w.posted).toEqual([]);
  });

  it("caps closes per run, longest quiet first", async () => {
    const issues = Array.from({ length: QUIET_CLOSE_CAP + 5 }, (_, i) => ({
      id: String(2000 + i),
      firstSeen: "2026-10-01T00:00:00Z",
      lastSeen: new Date(Date.parse("2026-11-01T00:00:00Z") - i).toISOString(),
      project: { slug: "api" },
    }));
    const findings = issues.map((i) => open(i.id));
    const w = world("sentry", { findings }, issues);
    const r = await w.close(later);
    expect(r.closed).toHaveLength(QUIET_CLOSE_CAP);
    expect(r.closed[0]).toBe(String(2000 + QUIET_CLOSE_CAP + 4));
    expect(r.deferred).toBe(5);
  });
});

describe("Datadog: hold, return, quiet close", () => {
  const BURST = "11111111-0000-0000-0000-000000000001";
  const LAST = 1671620003100;
  const scanAt = (now: number, prior: PriorFinding[]) =>
    scanRepo(world("datadog", { findings: [] }).provider, {
      repo: "acme/api",
      projectRepoMap: { "orders-api": "acme/api", billing: null },
      prior,
      now: () => now,
    });
  const statusOf = (r: Awaited<ReturnType<typeof scanAt>>) =>
    r.findings.find((f) => f.fingerprint === BURST);

  it("holds a burst, and opens it when it returns after being resolved", async () => {
    const held = await scanAt(LAST + DAY, []);
    expect(statusOf(held)?.status).toBe("tracking");
    const back = await scanAt(LAST + DAY, [
      open(BURST, { status: "resolved" }),
    ]);
    expect(statusOf(back)?.detail.openedReason).toBe("returned");
  });

  it("resolves the held burst after 14 quiet days", async () => {
    const w = world("datadog", {
      findings: [open(BURST, { status: "tracking" })],
    });
    expect((await w.close(LAST + 14 * DAY - 1)).closed).toEqual([]);
    expect((await w.close(LAST + 14 * DAY)).closed).toEqual([BURST]);
    expect(w.resolved).toEqual([BURST]);
  });
});
