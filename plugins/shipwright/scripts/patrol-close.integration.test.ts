/**
 * plugins/shipwright/scripts/patrol-close.integration.test.ts
 *
 * The task-store boundary of the patrol close rule: listing a patrol's open
 * tasks (paged) and closing each gone finding's task through
 * POST /tasks/:id/close-unstarted. The store is an injected fetch double that
 * behaves like the real routes (a started task answers 409), so no global is
 * touched.
 */

import { describe, expect, test } from "bun:test";
import { runPatrolClose, type ScanReport } from "./patrol-close.ts";

const REPO = "example-org/widget";
const TOKEN = "test-token-value";

interface StoredTask {
  id: string;
  status: string;
  source: string;
  repo: string;
  claimedBy?: string | null;
  pr?: number | null;
  blockedReason?: string | null;
  note?: string | null;
}

/** A fake task store answering GET /tasks and POST /tasks/:id/close-unstarted. */
function fakeStore(
  tasks: StoredTask[],
  opts: {
    pageSize?: number;
    listStatus?: number;
    unblockStatus?: number;
  } = {},
) {
  const requests: Array<{
    method: string;
    url: string;
    body?: unknown;
    auth?: string | null;
  }> = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      url: url.pathname + url.search,
      body,
      auth: headers.get("authorization"),
    });
    if (method === "GET" && url.pathname === "/tasks") {
      if (opts.listStatus)
        return new Response("{}", { status: opts.listStatus });
      const statuses = (url.searchParams.get("status") ?? "").split(",");
      const prefix = url.searchParams.get("idPrefix") ?? "";
      const repo = url.searchParams.get("repo");
      const matching = tasks.filter(
        (t) =>
          statuses.includes(t.status) &&
          t.id.startsWith(prefix) &&
          t.repo === repo,
      );
      const size = opts.pageSize ?? 1000;
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const page = matching.slice(start, start + size);
      const next = start + size < matching.length ? String(start + size) : null;
      return Response.json({
        tasks: page,
        total: matching.length,
        nextCursor: next,
      });
    }
    const m = /^\/tasks\/([^/]+)\/close-unstarted$/.exec(url.pathname);
    if (method === "POST" && m) {
      const task = tasks.find((t) => t.id === decodeURIComponent(m[1]));
      if (!task) return Response.json({ error: "not found" }, { status: 404 });
      const unstarted =
        !task.claimedBy &&
        task.pr == null &&
        (task.status === "pending" ||
          (task.status === "blocked" &&
            task.blockedReason?.startsWith("needs-review:")));
      if (!unstarted)
        return Response.json({ error: "started" }, { status: 409 });
      task.status = "cancelled";
      task.note = (body as { reason: string }).reason;
      return Response.json(task);
    }
    const patch = /^\/tasks\/([^/]+)$/.exec(url.pathname);
    if (method === "PATCH" && patch) {
      const task = tasks.find((t) => t.id === decodeURIComponent(patch[1]));
      if (!task) return Response.json({ error: "not found" }, { status: 404 });
      // The real route refuses status "pending" from an agent token.
      if ((body as { status?: string }).status === "pending")
        return Response.json({ error: "use /release" }, { status: 400 });
      Object.assign(task, body);
      return Response.json(task);
    }
    const unblock = /^\/tasks\/([^/]+)\/unblock$/.exec(url.pathname);
    if (method === "POST" && unblock) {
      const task = tasks.find((t) => t.id === decodeURIComponent(unblock[1]));
      if (task?.status !== "blocked")
        return Response.json({ error: "not blocked" }, { status: 409 });
      if (opts.unblockStatus)
        return new Response("{}", { status: opts.unblockStatus });
      // The real route clears the reason and code.
      task.status = "pending";
      task.blockedReason = null;
      return Response.json(task);
    }
    return new Response("unexpected", { status: 500 });
  };
  return { fetchFn: fetchFn as typeof fetch, requests };
}

const env = (check: string, extra: Partial<StoredTask> = {}): StoredTask => ({
  id: `environments-${check}-widget-2026-W52`,
  status: "pending",
  source: "environments-fix",
  repo: REPO,
  ...extra,
});

const REPORT: ScanReport = {
  scan: "environments-scan",
  outcome: "ok",
  reported: ["staged-canary"],
  skipped: [],
};

describe("runPatrolClose", () => {
  test("cancels unstarted tasks for gone findings and leaves everything else untouched", async () => {
    const tasks = [
      env("lockfile"),
      env("error-tracking", {
        status: "blocked",
        blockedReason: "needs-review: pick one",
      }),
      env("tool-versions", { status: "in_progress", claimedBy: "agent-1" }),
      env("structured-logging", { status: "pr_open", pr: 9 }),
      env("tracing-metrics", { status: "approved", pr: 10 }),
      env("preview-environment", { status: "pending", pr: 11 }),
      env("staged-canary"),
    ];
    const { fetchFn, requests } = fakeStore(tasks);
    const out = await runPatrolClose(
      { patrol: "environments", repo: REPO, report: REPORT },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );

    expect(out.closed.sort()).toEqual([
      "environments-error-tracking-widget-2026-W52",
      "environments-lockfile-widget-2026-W52",
    ]);
    expect(out.started).toEqual([
      "environments-preview-environment-widget-2026-W52",
    ]);
    expect(out.kept).toEqual([
      {
        id: "environments-staged-canary-widget-2026-W52",
        why: "still reported: staged-canary",
      },
    ]);
    expect(out.failed).toEqual([]);

    // Started work never reached the close route: the list asks for pending and blocked only.
    const list = requests.find((r) => r.method === "GET");
    expect(list?.url).toContain("status=pending%2Cblocked");
    expect(list?.url).toContain("idPrefix=environments-");
    expect(requests.every((r) => r.auth === `Bearer ${TOKEN}`)).toBe(true);
    const closes = requests
      .filter((r) => r.method === "POST")
      .map((r) => r.url);
    expect(closes).not.toContain(
      "/tasks/environments-tool-versions-widget-2026-W52/close-unstarted",
    );

    const byId = new Map(tasks.map((t) => [t.id, t]));
    expect(byId.get("environments-lockfile-widget-2026-W52")?.note).toContain(
      "environments-scan",
    );
    for (const id of [
      "environments-tool-versions-widget-2026-W52",
      "environments-structured-logging-widget-2026-W52",
      "environments-tracing-metrics-widget-2026-W52",
      "environments-preview-environment-widget-2026-W52",
      "environments-staged-canary-widget-2026-W52",
    ]) {
      expect(byId.get(id)?.note ?? null).toBeNull();
    }
    expect(byId.get("environments-tool-versions-widget-2026-W52")?.status).toBe(
      "in_progress",
    );
  });

  test("a failed scan makes no store call at all", async () => {
    const { fetchFn, requests } = fakeStore([env("lockfile")]);
    const out = await runPatrolClose(
      {
        patrol: "environments",
        repo: REPO,
        report: { ...REPORT, outcome: "failed" },
      },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.closed).toEqual([]);
    expect(out.held).toContain("failed");
    expect(requests).toEqual([]);
  });

  test("follows nextCursor before closing anything", async () => {
    const tasks = [env("lockfile"), env("tool-versions"), env("staged-canary")];
    const { fetchFn, requests } = fakeStore(tasks, { pageSize: 1 });
    const out = await runPatrolClose(
      { patrol: "environments", repo: REPO, report: REPORT },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.closed).toHaveLength(2);
    const firstPost = requests.findIndex((r) => r.method === "POST");
    expect(
      requests.slice(0, firstPost).filter((r) => r.method === "GET"),
    ).toHaveLength(3);
  });

  test("a listing failure throws before anything is closed, without leaking the token", async () => {
    const { fetchFn, requests } = fakeStore([env("lockfile")], {
      listStatus: 503,
    });
    const err = await runPatrolClose(
      { patrol: "environments", repo: REPO, report: REPORT },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    ).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("503");
    expect(String(err)).not.toContain(TOKEN);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  test("dry run lists what would close and writes nothing", async () => {
    const { fetchFn, requests } = fakeStore([env("lockfile")]);
    const out = await runPatrolClose(
      { patrol: "environments", repo: REPO, report: REPORT, dryRun: true },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.closed).toEqual([]);
    expect(out.wouldClose).toEqual(["environments-lockfile-widget-2026-W52"]);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  test("an unexpected close error is reported per task and does not stop the others", async () => {
    const tasks = [env("lockfile"), env("tool-versions")];
    const store = fakeStore(tasks);
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input).includes("lockfile") && init?.method === "POST")
        return new Response("boom", { status: 500 });
      return store.fetchFn(input, init);
    }) as typeof fetch;
    const out = await runPatrolClose(
      { patrol: "environments", repo: REPO, report: REPORT },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.failed).toEqual([
      { id: "environments-lockfile-widget-2026-W52", status: 500 },
    ]);
    expect(out.closed).toEqual(["environments-tool-versions-widget-2026-W52"]);
  });
});

describe("runPatrolClose — reopening a regressed error issue", () => {
  const selfClosed = (id: string, extra: Partial<StoredTask> = {}) => ({
    id,
    status: "cancelled",
    source: "error-fix",
    repo: REPO,
    note: "patrol self-close: error-scan no longer reports it",
    ...extra,
  });
  const report: ScanReport = {
    scan: "error-scan",
    outcome: "ok",
    reported: ["101", "102"],
    skipped: [],
  };

  test("restores pending and blocked-for-review tasks without PATCHing pending", async () => {
    const tasks: StoredTask[] = [
      selfClosed("error-101"),
      selfClosed("error-102", { blockedReason: "needs-review: which fix?" }),
    ];
    const { fetchFn, requests } = fakeStore(tasks);
    const out = await runPatrolClose(
      { patrol: "error", repo: REPO, report },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.reopened).toEqual(["error-101", "error-102"]);
    expect(
      requests.filter((r) => r.method === "PATCH").map((r) => r.body),
    ).toEqual([
      {
        status: "blocked",
        cancelledAt: null,
        note: null,
        blockedReason: expect.stringMatching(/^patrol reopen: /),
        reasonCode: "patrol_reopen",
      },
      {
        status: "blocked",
        cancelledAt: null,
        note: null,
        blockedReason: "needs-review: which fix?",
        reasonCode: "needs_review",
      },
    ]);
    expect(out.failed).toEqual([]);
    expect(tasks.map((t) => [t.status, t.note])).toEqual([
      ["pending", null],
      ["blocked", null],
    ]);
  });

  test("a failed unblock leaves the task blocked with a reason that says why", async () => {
    const tasks: StoredTask[] = [selfClosed("error-101")];
    const { fetchFn } = fakeStore(tasks, { unblockStatus: 500 });
    const out = await runPatrolClose(
      { patrol: "error", repo: REPO, report },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.failed).toEqual([{ id: "error-101", status: 500 }]);
    expect(tasks[0].status).toBe("blocked");
    expect(tasks[0].blockedReason).toMatch(
      /^patrol reopen: .+ Recommendation: unblock it because /,
    );
  });

  test("dry run lists what would reopen and writes nothing", async () => {
    const { fetchFn, requests } = fakeStore([selfClosed("error-101")]);
    const out = await runPatrolClose(
      { patrol: "error", repo: REPO, report, dryRun: true },
      { baseUrl: "http://store.test", token: TOKEN, fetchFn },
    );
    expect(out.wouldReopen).toEqual(["error-101"]);
    expect(requests.every((r) => r.method === "GET")).toBe(true);
  });
});

describe("patrol-close CLI exit codes", () => {
  const script = `${import.meta.dir}/patrol-close.ts`;
  // An unroutable store: none of these runs may reach it.
  const env = {
    ...process.env,
    SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:1",
    SHIPWRIGHT_TASK_STORE_TOKEN: TOKEN,
  };
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["bun", script, ...args], { env });
    return { code: p.exitCode, err: p.stderr.toString() };
  };

  test("a usage error exits 2", () => {
    expect(run(["--patrol", "nope"]).code).toBe(2);
  });

  test("an unreadable scan report exits 1 and closes nothing", () => {
    const out = run([
      "--patrol",
      "environments",
      "--repo",
      REPO,
      "--report",
      "/nonexistent/report.json",
    ]);
    expect(out.code).toBe(1);
    expect(out.err).toContain("closed nothing");
    expect(out.err).not.toContain(TOKEN);
  });
});
