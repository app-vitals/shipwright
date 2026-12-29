import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunCmd } from "./gitleaks.ts";
import { runPatrol } from "./patrol.ts";

const SECRET_A = "synthetic-alpha-Value-9876543210";
const SECRET_B = "fake/beta+value=zz&yy 424242";
const SECRET_C = "synthetic-gamma-Value-1122334455";
const ENV = {
  SHIPWRIGHT_API_URL: "https://api.test",
  SHIPWRIGHT_AGENT_ID: "agent-1",
  SHIPWRIGHT_AGENT_API_KEY: "agent-key-0000",
  SHIPWRIGHT_TASK_STORE_URL: "https://store.test",
  SHIPWRIGHT_TASK_STORE_TOKEN: "store-token-0000",
  KEY_A: SECRET_A,
  KEY_B: SECRET_B,
  KEY_C: SECRET_C,
  NOT_SECRET: "synthetic-plain-Value-5555555555",
};

let dir: string;
const j = (o: object) => JSON.stringify(o);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leak-patrol-"));
  mkdirSync(join(dir, "proj"));
  writeFileSync(
    join(dir, "proj", "s1.jsonl"),
    [
      j({
        sessionId: "s1",
        timestamp: "2026-02-01T00:00:00Z",
        message: `env: ${SECRET_A}`,
      }),
      j({
        sessionId: "s1",
        timestamp: "2026-02-01T00:05:00Z",
        message: `q=${encodeURIComponent(SECRET_B)}`,
      }),
      j({
        sessionId: "s1",
        timestamp: "2026-02-01T00:06:00Z",
        message: `plain ${ENV.NOT_SECRET}`,
      }),
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "proj", "s2.jsonl"),
    `${j({ sessionId: "s2", timestamp: "2026-02-02T00:00:00Z", message: SECRET_A })}\n`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeServer(
  activeTasks: unknown[] = [],
  runs: unknown[] = [],
  secretKeys: string[] = ["KEY_A", "KEY_B", "KEY_C"],
) {
  const taskQueries: URLSearchParams[] = [];
  const posted: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const patched: { path: string; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${u.pathname}`);
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status });
    if (u.pathname === "/agents/agent-1/envs")
      return json({ env: {}, secretKeys });
    if (u.pathname === "/agents/agent-1/crons")
      return json([
        { id: "c-other", name: "other" },
        { id: "c-leak", name: "leak-patrol" },
      ]);
    if (u.pathname === "/agents/agent-1/crons/c-leak/runs")
      return json({ items: runs, total: runs.length });
    if (u.pathname === "/tasks") {
      taskQueries.push(u.searchParams);
      const st = u.searchParams.get("status");
      return json({
        tasks: activeTasks.filter(
          (t) => (t as { status: string }).status === st,
        ),
        nextCursor: null,
      });
    }
    if (u.pathname === "/tasks/bulk") {
      posted.push(
        ...(JSON.parse(String(init?.body)) as Record<string, unknown>[]),
      );
      return json({}, 201);
    }
    if (u.pathname.startsWith("/tasks/") && init?.method === "PATCH") {
      patched.push({ path: u.pathname, body: JSON.parse(String(init.body)) });
      return json({});
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchFn, posted, patched, calls, taskQueries };
}

/** gitleaks absent: keeps these tests independent of the host PATH. */
const noGitleaks: RunCmd = () => ({ status: null, error: new Error("ENOENT") });

/**
 * Fake gitleaks: `version` succeeds and `dir` writes `report` (a function of
 * the scanned directory) to --report-path. Never invokes a real binary.
 */
function fakeGitleaks(report: (root: string) => unknown[], dirStatus = 0) {
  const calls: string[][] = [];
  const runCmd: RunCmd = (_cmd, args) => {
    calls.push(args);
    if (args[0] === "dir") {
      const out = args[args.indexOf("--report-path") + 1] as string;
      writeFileSync(out, JSON.stringify(report(args[1] as string)));
      return { status: dirStatus };
    }
    return { status: 0 };
  };
  return { runCmd, calls };
}

const run = (fetchFn: typeof fetch, extra = {}) =>
  runPatrol({
    env: ENV,
    fetchFn,
    projectsDir: dir,
    now: () => new Date("2026-03-01T00:00:00Z"),
    runCmd: noGitleaks,
    ...extra,
  });

describe("runPatrol", () => {
  it("files one HITL task per leaked var and never includes secret values", async () => {
    const s = fakeServer();
    const r = await run(s.fetchFn);
    expect(r.outcome).toBe("ok");
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["KEY_A", "KEY_B"]);
    const a = s.posted[0] as {
      hitl: boolean;
      metadata: { leakPatrol: { sessions: string[]; firstSeen: string } };
    };
    expect(a.hitl).toBe(true);
    expect(s.posted.every((p) => p.repo === null)).toBe(true);
    expect(s.posted.every((p) => p.assignee === "agent-1")).toBe(true);
    expect(a.metadata.leakPatrol.sessions).toEqual(["s2", "s1"]);
    expect(a.metadata.leakPatrol.firstSeen).toBe("2026-02-01T00:00:00Z");
    const blob = JSON.stringify([s.posted, r]);
    for (const v of [
      SECRET_A,
      SECRET_B,
      SECRET_C,
      ENV.NOT_SECRET,
      encodeURIComponent(SECRET_B),
    ])
      expect(blob).not.toContain(v);
  });

  it("does not log secret values", async () => {
    const logs: string[] = [];
    await run(fakeServer().fetchFn, { log: (m: string) => logs.push(m) });
    expect(logs.length).toBeGreaterThan(0);
    for (const v of [SECRET_A, SECRET_B])
      expect(logs.join("\n")).not.toContain(v);
  });

  it("skips a var with an active task but files for one whose task is closed", async () => {
    const meta = (envVar: string) => ({
      leakPatrol: { agentId: "agent-1", envVar },
    });
    const s = fakeServer([
      { id: "t1", status: "pending", metadata: meta("KEY_A") },
      { id: "t2", status: "done", metadata: meta("KEY_B") },
    ]);
    const r = await run(s.fetchFn);
    expect(r.skipped).toEqual(["KEY_A"]);
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["KEY_B"]);
  });

  it("only scans transcript lines newer than since", async () => {
    const s = fakeServer();
    const r = await run(s.fetchFn, { since: "2026-02-01T12:00:00Z" });
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["KEY_A"]);
    expect(r.outcome).toBe("ok");
  });

  it("dedups via an assignee-scoped query and finds an active repo-less task", async () => {
    const s = fakeServer([
      {
        id: "t1",
        status: "in_progress",
        repo: null,
        assignee: "agent-1",
        metadata: { leakPatrol: { agentId: "agent-1", envVar: "KEY_A" } },
      },
    ]);
    const r = await run(s.fetchFn);
    expect(r.skipped).toEqual(["KEY_A"]);
    expect(s.taskQueries.length).toBeGreaterThan(0);
    for (const q of s.taskQueries) {
      expect(q.get("assignee")).toBe("agent-1");
      expect(q.get("source")).toBe("leak-scan");
      expect(q.has("repo")).toBe(false);
    }
  });

  it("derives SINCE from the last completed cron run's startedAt", async () => {
    const s = fakeServer(
      [],
      [
        {
          startedAt: "2026-02-01T12:00:00Z",
          outcome: "completed",
          skipped: false,
        },
        { startedAt: "2026-02-20T00:00:00Z", outcome: "failed", skipped: false },
      ],
    );
    await run(s.fetchFn);
    // KEY_B's only hit is before the completed run's startedAt; KEY_A has s2.
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["KEY_A"]);
    expect(s.calls).toContain("GET /agents/agent-1/crons/c-leak/runs");
  });

  it("scans everything on the first run (no runs) and never calls the recorder API", async () => {
    const s = fakeServer();
    await run(s.fetchFn);
    expect(s.posted.length).toBe(2);
    expect(s.calls.some((c) => c.includes("cron-runs"))).toBe(false);
  });

  it("scans everything when the cron is not found", async () => {
    const s = fakeServer();
    const f = ((url: string | URL | Request, init?: RequestInit) =>
      new URL(String(url)).pathname === "/agents/agent-1/crons"
        ? Promise.resolve(new Response("[]"))
        : s.fetchFn(url, init)) as typeof fetch;
    const logs: string[] = [];
    await run(f, { log: (m: string) => logs.push(m) });
    expect(s.posted.length).toBe(2);
    expect(logs.some((m) => m.includes('cron "leak-patrol" not found'))).toBe(
      true,
    );
  });

  it("warns and scans everything when the named cron is not in the list", async () => {
    const s = fakeServer(
      [],
      [{ startedAt: "2026-02-01T12:00:00Z", outcome: "completed" }],
    );
    const logs: string[] = [];
    await run(s.fetchFn, {
      cronId: "no-such-cron",
      log: (m: string) => logs.push(m),
    });
    expect(s.posted.length).toBe(2);
    expect(s.calls.some((c) => c.includes("/runs"))).toBe(false);
    expect(logs.some((m) => m.includes('cron "no-such-cron" not found'))).toBe(
      true,
    );
  });

  it("resolves the cron by id as well as by name", async () => {
    const runs = [
      { startedAt: "2026-02-01T12:00:00Z", outcome: "completed", skipped: false },
    ];
    for (const cronId of ["c-leak", "leak-patrol"]) {
      const s = fakeServer([], runs);
      await run(s.fetchFn, { cronId });
      expect(s.calls).toContain("GET /agents/agent-1/crons/c-leak/runs");
      expect(
        s.posted.map(
          (p) =>
            (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol
              .envVar,
        ),
      ).toEqual(["KEY_A"]);
    }
  });

  it("posts repo: null and assignee in the /tasks/bulk body", async () => {
    const s = fakeServer();
    await run(s.fetchFn);
    expect(s.calls).toContain("POST /tasks/bulk");
    expect(s.posted.length).toBe(2);
    for (const p of s.posted) {
      expect(p).toHaveProperty("repo", null);
      expect(p.assignee).toBe("agent-1");
    }
  });

  it("is a no-op with no leaks and posts nothing on dry-run", async () => {
    const clean = mkdtempSync(join(tmpdir(), "leak-clean-"));
    try {
      const s = fakeServer();
      expect((await run(s.fetchFn, { projectsDir: clean })).outcome).toBe(
        "no_op",
      );
      const d = fakeServer();
      const r = await run(d.fetchFn, { dryRun: true });
      expect(r.metrics.filed).toBe(2);
      expect(d.posted).toEqual([]);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  });
});

describe("runPatrol gitleaks sweep (fake runCmd)", () => {
  const twoRules = (root: string) => [
    {
      RuleID: "github-pat",
      File: join(root, "proj", "s1.jsonl"),
      StartLine: 1,
      Secret: "REDACTED",
      Match: "token=REDACTED",
    },
    {
      RuleID: "aws-access-token",
      File: join(root, "proj", "s2.jsonl"),
      StartLine: 1,
    },
  ];

  it("files env-var and rule tasks in one /tasks/bulk call", async () => {
    const s = fakeServer();
    const g = fakeGitleaks(twoRules);
    const r = await run(s.fetchFn, { runCmd: g.runCmd });
    expect(s.calls.filter((c) => c === "POST /tasks/bulk")).toHaveLength(1);
    const meta = s.posted.map(
      (p) =>
        (p.metadata as { leakPatrol: Record<string, unknown> }).leakPatrol,
    );
    expect(meta.map((m) => m.envVar ?? m.rule)).toEqual([
      "KEY_A",
      "KEY_B",
      "aws-access-token",
      "github-pat",
    ]);
    const pat = s.posted[3] as {
      hitl: boolean;
      metadata: { leakPatrol: { rule: string; locations: unknown[] } };
    };
    expect(pat.hitl).toBe(true);
    expect(pat.metadata.leakPatrol.rule).toBe("github-pat");
    expect(pat.metadata.leakPatrol.locations).toEqual([
      { file: join(dir, "proj", "s1.jsonl"), line: 1 },
    ]);
    expect(r.metrics.rules).toBe(2);
    expect(r.metrics.filed).toBe(4);
    expect(JSON.stringify(s.posted)).not.toContain("token=REDACTED");
  });

  it("skips a rule whose locations are all in an active task", async () => {
    const active = [
      {
        status: "pending",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            rule: "github-pat",
            locations: [{ file: join(dir, "proj", "s1.jsonl"), line: 1 }],
          },
        },
      },
      {
        status: "in_progress",
        metadata: { leakPatrol: { agentId: "agent-1", envVar: "KEY_A" } },
      },
      {
        status: "blocked",
        metadata: { leakPatrol: { agentId: "agent-1", envVar: "KEY_B" } },
      },
      {
        status: "pending",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            rule: "aws-access-token",
            locations: [{ file: join(dir, "proj", "s2.jsonl"), line: 1 }],
          },
        },
      },
    ];
    const s = fakeServer(active);
    const r = await run(s.fetchFn, {
      runCmd: fakeGitleaks(twoRules).runCmd,
    });
    expect(r.skipped).toEqual([
      "KEY_A",
      "KEY_B",
      "aws-access-token",
      "github-pat",
    ]);
    expect(r.filed).toEqual([]);
    expect(s.posted).toEqual([]);
  });

  const openPat = (status = "pending") => ({
    id: "leak-open",
    status,
    metadata: {
      leakPatrol: {
        agentId: "agent-1",
        rule: "github-pat",
        firstSeen: "2026-01-01T00:00:00Z",
        locations: [{ file: join(dir, "proj", "s1.jsonl"), line: 1 }],
        sessions: ["s1"],
      },
    },
  });
  const twoPats = (root: string) => [
    { RuleID: "github-pat", File: join(root, "proj", "s1.jsonl"), StartLine: 1 },
    { RuleID: "github-pat", File: join(root, "proj", "s2.jsonl"), StartLine: 1 },
  ];

  it("updates the open rule task rather than filing a second one", async () => {
    const s = fakeServer([openPat()], [], []);
    const r = await run(s.fetchFn, { runCmd: fakeGitleaks(twoPats).runCmd });
    expect(s.posted).toEqual([]);
    expect(s.patched.map((p) => p.path)).toEqual(["/tasks/leak-open"]);
    const body = s.patched[0]?.body as {
      description: string;
      metadata: { leakPatrol: Record<string, unknown> };
    };
    expect(Object.keys(body).sort()).toEqual(["description", "metadata"]);
    expect(body.metadata.leakPatrol.locationCount).toBe(2);
    expect(body.metadata.leakPatrol.sessionCount).toBe(2);
    expect(body.metadata.leakPatrol.lastSeen).toBe("2026-03-01T00:00:00.000Z");
    expect(r.updated).toEqual(["leak-open"]);
    expect(r.metrics.updated).toBe(1);
    expect(r.metrics.filed).toBe(0);
  });

  it("files a new rule task once the previous one is closed", async () => {
    const s = fakeServer([openPat("done")], [], []);
    await run(s.fetchFn, { runCmd: fakeGitleaks(twoPats).runCmd });
    expect(s.patched).toEqual([]);
    expect(s.posted).toHaveLength(1);
  });

  it("does not patch on dry-run", async () => {
    const s = fakeServer([openPat()], [], []);
    const r = await run(s.fetchFn, {
      runCmd: fakeGitleaks(twoPats).runCmd,
      dryRun: true,
    });
    expect(s.patched).toEqual([]);
    expect(r.updated).toEqual(["leak-open"]);
  });

  it("writes nothing when a patch body contains a secret value", async () => {
    const task = openPat();
    task.metadata.leakPatrol.sessions = [SECRET_C];
    const s = fakeServer([task]);
    await expect(
      run(s.fetchFn, { runCmd: fakeGitleaks(twoPats).runCmd }),
    ).rejects.toThrow("refusing to post: payload contains a secret value");
    expect(s.posted).toEqual([]);
    expect(s.patched).toEqual([]);
  });

  it("reports a failed patch by method, path and status only", async () => {
    const s = fakeServer([openPat()], [], []);
    const f = ((url: string | URL | Request, init?: RequestInit) =>
      init?.method === "PATCH"
        ? Promise.resolve(new Response("body text", { status: 500 }))
        : s.fetchFn(url, init)) as typeof fetch;
    await expect(
      run(f, { runCmd: fakeGitleaks(twoPats).runCmd }),
    ).rejects.toThrow(/^PATCH \/tasks\/leak-open -> 500$/);
  });

  it("does not file generic-api-key matches but counts them", async () => {
    const report = (root: string) => [
      {
        RuleID: "generic-api-key",
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 1,
      },
    ];
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, { runCmd: fakeGitleaks(report).runCmd });
    expect(r.outcome).toBe("no_op");
    expect(r.metrics.ignored).toBe(1);
    expect(r.metrics.rules).toBe(0);
    expect(s.posted).toEqual([]);
  });

  it("reports the ignored count alongside a filed specific rule", async () => {
    const report = (root: string) =>
      ["github-pat", "generic-api-key"].map((RuleID, i) => ({
        RuleID,
        File: join(root, "proj", "s1.jsonl"),
        StartLine: i + 1,
      }));
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, { runCmd: fakeGitleaks(report).runCmd });
    expect(r.outcome).toBe("ok");
    expect(r.metrics.ignored).toBe(1);
    expect(r.metrics.rules).toBe(1);
    expect(
      s.posted.map(
        (p) => (p.metadata as { leakPatrol: { rule?: string } }).leakPatrol.rule,
      ),
    ).toEqual(["github-pat"]);
  });

  it("keeps only rule findings on lines newer than since", async () => {
    // s1 line 1 is 2026-02-01T00:00, line 3 is 00:06; since sits between.
    const s = fakeServer();
    const report = (root: string) => [
      { RuleID: "old-rule", File: join(root, "proj", "s1.jsonl"), StartLine: 1 },
      { RuleID: "new-rule", File: join(root, "proj", "s1.jsonl"), StartLine: 3 },
    ];
    const r = await run(s.fetchFn, {
      runCmd: fakeGitleaks(report).runCmd,
      since: "2026-02-01T00:05:30Z",
      dryRun: true,
    });
    expect(r.metrics.rules).toBe(1);
    expect(r.filed.some((id) => id.includes("new-rule"))).toBe(true);
    expect(r.filed.some((id) => id.includes("old-rule"))).toBe(false);
  });

  it("still files env-var tasks when the gitleaks sweep fails", async () => {
    const logs: string[] = [];
    const s = fakeServer();
    const r = await run(s.fetchFn, {
      runCmd: fakeGitleaks(twoRules, 2).runCmd,
      log: (m: string) => logs.push(m),
    });
    expect(r.outcome).toBe("ok");
    expect(r.metrics.rules).toBe(0);
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["KEY_A", "KEY_B"]);
    expect(
      logs.some((l) =>
        l.startsWith("gitleaks sweep failed; env-var scan continues"),
      ),
    ).toBe(true);
  });

  it("files rule tasks when no env var leaked (secretKeys: [])", async () => {
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, { runCmd: fakeGitleaks(twoRules).runCmd });
    expect(r.outcome).toBe("ok");
    expect(r.metrics.leaked).toBe(0);
    expect(s.calls.filter((c) => c === "POST /tasks/bulk")).toHaveLength(1);
    expect(
      s.posted.map(
        (p) => (p.metadata as { leakPatrol: { rule?: string } }).leakPatrol.rule,
      ),
    ).toEqual(["aws-access-token", "github-pat"]);
    expect(r.metrics.filed).toBe(2);
  });

  it("logs a skip and runs the env-var scan when gitleaks is absent", async () => {
    const logs: string[] = [];
    const r = await run(fakeServer().fetchFn, {
      log: (m: string) => logs.push(m),
    });
    expect(r.metrics.filed).toBe(2);
    expect(logs).toContain(
      "gitleaks not found on PATH; skipping the gitleaks sweep",
    );
  });
});
