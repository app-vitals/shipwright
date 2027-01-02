import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mergePatch } from "../../../../task-store/src/merge-patch.ts";
import { maskValue } from "./classify.ts";
import { githubToken } from "./github-token.fixture.ts";
import type { RunCmd } from "./gitleaks.ts";
import { formatSummary, type LeakMetadata, runPatrol } from "./patrol.ts";

const SECRET_A = "synthetic-alpha-Value-9876543210";
const SECRET_B = "fake/beta+value=zz&yy 424242";
const SECRET_C = "synthetic-gamma-Value-1122334455";
// Key-shaped values are assembled at runtime so no scanner flags this file.
const key = (body: string) => ["gh", "p_", body].join("");
const MATCHED = githubToken("aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0");
const ENV = {
  SHIPWRIGHT_API_URL: "https://api.test",
  SHIPWRIGHT_AGENT_ID: "agent-1",
  SHIPWRIGHT_AGENT_API_KEY: "broker-managed",
  SHIPWRIGHT_TASK_STORE_URL: "https://store.test",
  SHIPWRIGHT_TASK_STORE_TOKEN: "broker-managed",
  VAR_A: SECRET_A,
  VAR_B: SECRET_B,
  VAR_C: SECRET_C,
  PLAIN_VALUE: "synthetic-plain-Value-5555555555",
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
        message: `plain ${ENV.PLAIN_VALUE}`,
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
  secretKeys: string[] = ["VAR_A", "VAR_B", "VAR_C"],
  agentName?: string,
  // Names held as env vars on the agent; by default, every flagged key.
  envNames: string[] = secretKeys,
  // Secrets-store names; undefined leaves the field out of the response.
  exposedSecretKeys?: string[],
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
    // The platform refuses an agent token here; a name is opt-in.
    if (u.pathname === "/agents/agent-1")
      return agentName
        ? json({ id: "agent-1", name: agentName })
        : json({ error: "forbidden" }, 403);
    if (u.pathname === "/agents/agent-1/envs")
      return json({
        env: Object.fromEntries(envNames.map((k) => [k, "***"])),
        secretKeys,
        exposedSecretKeys,
      });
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
          (t) => st === null || (t as { status: string }).status === st,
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

/** No scanner: keeps these tests independent of the host PATH. */
const noGitleaks: RunCmd = () => ({ status: null, error: new Error("ENOENT") });

/**
 * Fake gitleaks: `version` succeeds and `dir` prints `report` (a function of
 * the transcripts directory) to stdout. Never invokes a real binary.
 */
function fakeGitleaks(report: (root: string) => unknown[], dirStatus = 0) {
  const calls: string[][] = [];
  const runCmd: RunCmd = (cmd, args) => {
    if (cmd !== "gitleaks") return noGitleaks(cmd, args);
    calls.push(args);
    if (args[0] === "dir")
      return {
        status: dirStatus,
        stdout: JSON.stringify(report(dir)),
      };
    return { status: 0, stdout: "8.27.2\n" };
  };
  return { runCmd, calls };
}

const printOf = (value: string) => maskValue(value).fingerprint as string;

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
    ).toEqual(["VAR_A", "VAR_B"]);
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
      ENV.PLAIN_VALUE,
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

  it("skips a var with an active task and refiles a closed one still in settings", async () => {
    // Nothing new for the open task: its value and every match are recorded.
    // SECRET_B has spaces and `&`, so it has no fingerprint.
    const meta = (envVar: string, fingerprints: string[]) => ({
      leakPatrol: {
        agentId: "agent-1",
        envVar,
        lastSeen: "2026-02-28T00:00:00Z",
        fingerprints,
      },
    });
    const s = fakeServer([
      { id: "t1", status: "pending", metadata: meta("VAR_B", []) },
      {
        id: "t2",
        status: "done",
        metadata: meta("VAR_A", [printOf(SECRET_A)]),
      },
    ]);
    const r = await run(s.fetchFn);
    expect(r.skipped).toEqual(["VAR_B"]);
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["VAR_A"]);
    expect(s.posted[0]?.description).toContain("not replaced");
    expect(s.posted[0]?.description).toContain("`t2`");
    expect(s.patched).toEqual([]);
  });

  it("only scans transcript lines newer than since", async () => {
    const s = fakeServer();
    const r = await run(s.fetchFn, { since: "2026-02-01T12:00:00Z" });
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["VAR_A"]);
    expect(r.outcome).toBe("ok");
  });

  it("dedups via an assignee-scoped query and finds an active repo-less task", async () => {
    const s = fakeServer([
      {
        id: "t1",
        status: "in_progress",
        repo: null,
        assignee: "agent-1",
        metadata: { leakPatrol: { agentId: "agent-1", envVar: "VAR_A" } },
      },
    ]);
    const r = await run(s.fetchFn);
    expect(r.updated).toEqual(["t1"]);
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
        {
          startedAt: "2026-02-20T00:00:00Z",
          outcome: "failed",
          skipped: false,
        },
      ],
    );
    await run(s.fetchFn);
    // VAR_B's only hit is before the completed run's startedAt; VAR_A has s2.
    expect(
      s.posted.map(
        (p) =>
          (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar,
      ),
    ).toEqual(["VAR_A"]);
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
      {
        startedAt: "2026-02-01T12:00:00Z",
        outcome: "completed",
        skipped: false,
      },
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
      ).toEqual(["VAR_A"]);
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
      Secret: MATCHED,
      Match: `token=${MATCHED}`,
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
      (p) => (p.metadata as { leakPatrol: Record<string, unknown> }).leakPatrol,
    );
    expect(meta.map((m) => m.envVar ?? m.rule)).toEqual([
      "VAR_A",
      "VAR_B",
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
    expect(JSON.stringify(s.posted)).not.toContain(MATCHED);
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
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            envVar: "VAR_A",
            lastSeen: "2026-02-28T00:00:00Z",
            fingerprints: [printOf(SECRET_A)],
          },
        },
      },
      {
        status: "blocked",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            envVar: "VAR_B",
            lastSeen: "2026-02-28T00:00:00Z",
            fingerprints: [],
          },
        },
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
      "VAR_A",
      "VAR_B",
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
    {
      RuleID: "github-pat",
      File: join(root, "proj", "s1.jsonl"),
      StartLine: 1,
    },
    {
      RuleID: "github-pat",
      File: join(root, "proj", "s2.jsonl"),
      StartLine: 1,
    },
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
    expect(Object.keys(body).sort()).toEqual([
      "acceptanceCriteria",
      "complexity",
      "description",
      "metadata",
      "model",
    ]);
    expect(body.metadata.leakPatrol.locationCount).toBe(2);
    expect(body.metadata.leakPatrol.sessionCount).toBe(2);
    expect(body.metadata.leakPatrol.lastSeen).toBe("2026-03-01T00:00:00.000Z");
    expect(r.updated).toEqual(["leak-open"]);
    expect(r.metrics.updated).toBe(1);
    expect(r.metrics.filed).toBe(0);
  });

  it("refiles a closed rule key that is still in settings", async () => {
    const value = githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0");
    const task = openPat("done");
    const s = fakeServer(
      [
        {
          ...task,
          metadata: {
            leakPatrol: {
              ...task.metadata.leakPatrol,
              fingerprints: [printOf(value)],
            },
          },
        },
      ],
      [],
      ["VAR_C"],
    );
    const report = (root: string) =>
      twoPats(root).map((f) => ({ ...f, Secret: value }));
    const r = await run(s.fetchFn, {
      env: { ...ENV, VAR_C: value },
      runCmd: fakeGitleaks(report).runCmd,
    });
    expect(s.patched).toEqual([]);
    expect(s.posted).toHaveLength(1);
    expect(s.posted[0]?.description).toContain("not replaced");
    expect(s.posted[0]?.description).toContain("`leak-open`");
    expect(r.metrics.already_judged).toBe(0);
    expect(JSON.stringify(s.posted)).not.toContain(value);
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

  it.each([
    ["base64", Buffer.from(SECRET_B).toString("base64")],
    ["URL-encoded", encodeURIComponent(SECRET_B)],
  ])(
    "writes nothing when a patch body contains a %s secret value",
    async (_form, encoded) => {
      expect(encoded).not.toContain(SECRET_B);
      const task = openPat();
      task.metadata.leakPatrol.sessions = [encoded];
      const s = fakeServer([task]);
      await expect(
        run(s.fetchFn, { runCmd: fakeGitleaks(twoPats).runCmd }),
      ).rejects.toThrow("refusing to post: payload contains a secret value");
      expect(s.posted).toEqual([]);
      expect(s.patched).toEqual([]);
    },
  );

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
        (p) =>
          (p.metadata as { leakPatrol: { rule?: string } }).leakPatrol.rule,
      ),
    ).toEqual(["github-pat"]);
  });

  it("keeps only rule findings on lines newer than since", async () => {
    // s1 line 1 is 2026-02-01T00:00, line 3 is 00:06; since sits between.
    const s = fakeServer();
    const report = (root: string) => [
      {
        RuleID: "old-rule",
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 1,
      },
      {
        RuleID: "new-rule",
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 3,
      },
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
    ).toEqual(["VAR_A", "VAR_B"]);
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
        (p) =>
          (p.metadata as { leakPatrol: { rule?: string } }).leakPatrol.rule,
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
      "betterleaks not found on PATH; gitleaks not found on PATH; skipping the gitleaks sweep",
    );
  });
});

describe("runPatrol verifies matches before filing", () => {
  const REAL_1 = githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0");
  const REAL_2 = githubToken("Lp8Xd3Kf6Ny1Tq9Wm4Bz7Rc2Vh5Sg0");
  const SHORT = "Q7w2E9r4T1";
  const EXAMPLE = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
  const PLACEHOLDER = key("0".repeat(36));
  const MASKED = key("*".repeat(20));
  const FEATURE = "oauth-2025-04-20";

  /** A fixture transcript and the gitleaks report that goes with it. */
  function fixture() {
    const rows: [string, string, unknown][] = [];
    const add = (rule: string, value: string, row: unknown) =>
      rows.push([rule, value, row]);
    const at = (m: number) => `2026-02-01T00:0${m}:00Z`;
    const use = (id: string, name: string) => ({
      type: "assistant",
      timestamp: at(0),
      message: { content: [{ type: "tool_use", id, name, input: {} }] },
    });
    const result = (id: string, content: string, m: number) => ({
      type: "user",
      timestamp: at(m),
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    });
    const say = (content: string, m: number) => ({
      type: "user",
      timestamp: at(m),
      message: { content },
    });
    add("", "", use("t1", "Bash"));
    add("github-pat", REAL_1, result("t1", `GH=${REAL_1}`, 1));
    add("github-pat", REAL_1, result("t1", `${REAL_1}\n`, 2));
    add("generic-like-rule", REAL_1, say(`again ${REAL_1}`, 3));
    add("github-pat", REAL_2, say(`other ${REAL_2}`, 4));
    add("aws-access-token", EXAMPLE, say(EXAMPLE, 5));
    add("github-pat", PLACEHOLDER, say(PLACEHOLDER, 5));
    add("github-pat", MASKED, say(MASKED, 5));
    add("some-rule", FEATURE, {
      type: "api-request",
      timestamp: at(6),
      betas: `${FEATURE} ${REAL_2}`,
    });
    add("github-pat", REAL_2, {
      type: "api-request",
      timestamp: at(6),
      betas: `${FEATURE} ${REAL_2}`,
    });
    add("curl-auth-header", SHORT, say(SHORT, 7));
    const file = join(dir, "proj", "fx.jsonl");
    writeFileSync(file, rows.map((r) => JSON.stringify(r[2])).join("\n"));
    const report = () =>
      rows.flatMap(([RuleID, Secret], i) =>
        RuleID ? [{ RuleID, Secret, File: file, StartLine: i + 1 }] : [],
      );
    return { file, report };
  }

  const scan = (s: ReturnType<typeof fakeServer>, extra = {}) =>
    run(s.fetchFn, { env: { ...ENV, VAR_A: "broker-managed" }, ...extra });
  const meta = (p: Record<string, unknown>) =>
    (p.metadata as { leakPatrol: Record<string, any> }).leakPatrol;

  it("keeps a damaged copy of the agent's own token", async () => {
    const damaged = REAL_1.slice(0, -1) + (REAL_1.endsWith("a") ? "b" : "a");
    const file = join(dir, "proj", "own.jsonl");
    writeFileSync(file, j({ sessionId: "own", message: `GH=${damaged}` }));
    const report = () => [
      { RuleID: "github-pat", Secret: damaged, File: file, StartLine: 1 },
    ];
    const s = fakeServer();
    const r = await run(s.fetchFn, {
      env: { ...ENV, VAR_C: REAL_1 },
      runCmd: fakeGitleaks(report).runCmd,
    });
    expect(r.metrics.dropped).toBe(0);
    expect(s.posted.map((p) => meta(p).rule)).toContain("github-pat");
  });

  it("drops false matches, reports each key once and never records a value", async () => {
    const { report } = fixture();
    const s = fakeServer([], [], [], "Helper Bot");
    const logs: string[] = [];
    const r = await scan(s, {
      runCmd: fakeGitleaks(report).runCmd,
      log: (m: string) => logs.push(m),
    });

    expect(r.metrics).toMatchObject({
      dropped: 4,
      dropped_example: 1,
      dropped_placeholder: 1,
      dropped_masked: 1,
      dropped_feature_name: 1,
      rules: 3,
    });
    expect(s.posted.map((p) => meta(p).rule)).toEqual([
      "curl-auth-header",
      "generic-like-rule",
      "github-pat",
    ]);
    // REAL_1 matched two rules, so it sits under one; REAL_2 is separate.
    const [short, one, two] = s.posted.map(meta);
    expect(one?.keys).toMatchObject([
      { last4: REAL_1.slice(-4), count: 3, source: "message" },
    ]);
    expect(two?.keys).toMatchObject([
      { last4: REAL_2.slice(-4), count: 2, source: "request log" },
    ]);
    expect(short?.keys).toEqual([
      {
        kind: "curl-auth-header",
        source: "message",
        count: 1,
        example: expect.stringContaining("fx.jsonl:11"),
        facts: expect.objectContaining({ inUse: "not known" }),
      },
    ]);
    for (const p of s.posted) {
      expect(p.title).toContain("(Helper Bot, agent-1)");
      expect(p.description as string).toContain("Helper Bot (`agent-1`)");
    }
    const d = s.posted[1]?.description as string;
    expect(d).toContain(`ends in \`${REAL_1.slice(-4)}\``);
    expect(s.posted[0]?.description as string).not.toContain(SHORT.slice(-4));

    const everything = JSON.stringify([s.posted, r]) + logs.join("\n");
    for (const v of [REAL_1, REAL_2, SHORT]) {
      expect(everything).not.toContain(v);
      expect(everything).not.toContain(v.slice(-8));
    }
    for (const f of readdirSync(dir, { recursive: true }))
      expect(String(f)).toMatch(/^proj(\/(fx|s1|s2)\.jsonl)?$/);
  });

  it("still files with the id when the name lookup fails", async () => {
    for (const response of [
      undefined, // the fake server's own 403
      () => Promise.reject(new Error("socket hang up")),
      () => Promise.resolve(new Response("{}")),
    ]) {
      const s = fakeServer();
      const f = ((url: string | URL | Request, init?: RequestInit) =>
        new URL(String(url)).pathname === "/agents/agent-1" && response
          ? response()
          : s.fetchFn(url, init)) as typeof fetch;
      const logs: string[] = [];
      await run(f, { log: (m: string) => logs.push(m) });
      expect(s.posted[0]?.title).toBe("Rotate leaked key: VAR_A (agent-1)");
      expect(s.posted[0]?.description as string).toContain("`agent-1`");
      expect(
        logs.filter((l) => l.startsWith("warning: agent name lookup failed")),
      ).toHaveLength(1);
    }
  });

  it("flattens the agent name to one short line without backticks", async () => {
    const s = fakeServer();
    const f = ((url: string | URL | Request, init?: RequestInit) =>
      new URL(String(url)).pathname === "/agents/agent-1"
        ? Promise.resolve(
            new Response(
              JSON.stringify({ name: `Bot\n\`x\` ${"y".repeat(200)}` }),
            ),
          )
        : s.fetchFn(url, init)) as typeof fetch;
    await run(f);
    const title = s.posted[0]?.title as string;
    expect(title).toContain("(Bot x yyyy");
    expect(title).not.toMatch(/[\n`]/);
    expect(title.length).toBeLessThan(130);
  });

  it("describes env-var leaks with source, last 4 and place count", async () => {
    const s = fakeServer();
    await run(s.fetchFn);
    const d = s.posted[0]?.description as string;
    expect(d).toContain("Source: other");
    expect(d).toContain(`ends in \`${SECRET_A.slice(-4)}\``);
    expect(d).toContain("Places (file:line): 2");
  });

  it("shows no characters of a short env-var secret or short password", async () => {
    for (const value of [SHORT, `administrator:${SHORT}`]) {
      writeFileSync(
        join(dir, "proj", "s1.jsonl"),
        JSON.stringify({ message: `env: ${value}` }),
      );
      const s = fakeServer([], [], ["VAR_A"]);
      await run(s.fetchFn, { env: { ...ENV, VAR_A: value } });
      expect(s.posted).toHaveLength(1);
      expect(s.posted[0]?.description).toContain(
        "Key: no characters can be shown safely",
      );
      expect(JSON.stringify(s.posted)).not.toContain(SHORT.slice(-4));
    }
  });

  it("skips a broker placeholder but finds a real value in the same variable", async () => {
    for (const placeholder of ["broker-managed", "broker-managed:some-org"]) {
      writeFileSync(
        join(dir, "proj", "s1.jsonl"),
        JSON.stringify({ message: `GH_TOKEN=${placeholder}` }),
      );
      writeFileSync(join(dir, "proj", "s2.jsonl"), "");
      const s = fakeServer([], [], ["GH_TOKEN"]);
      const r = await run(s.fetchFn, {
        env: { ...ENV, GH_TOKEN: placeholder },
      });
      expect(r.outcome).toBe("no_op");
      expect(r.metrics.secrets_scanned).toBe(0);
      expect(s.posted).toEqual([]);
    }
    writeFileSync(
      join(dir, "proj", "s1.jsonl"),
      JSON.stringify({ message: MATCHED }),
    );
    const s = fakeServer([], [], ["GH_TOKEN"]);
    const r = await run(s.fetchFn, { env: { ...ENV, GH_TOKEN: MATCHED } });
    expect(r.filed).toHaveLength(1);
  });

  it("reports a match on an untimestamped trailing line once, not every run", async () => {
    writeFileSync(
      join(dir, "proj", "s1.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-02-01T00:00:00Z" }),
        JSON.stringify({ message: `${SECRET_A} ${MATCHED}` }),
      ].join("\n"),
    );
    writeFileSync(join(dir, "proj", "s2.jsonl"), "");
    const g = fakeGitleaks((root) => [
      {
        RuleID: "github-pat",
        Secret: MATCHED,
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 2,
      },
    ]);
    const first = await run(fakeServer().fetchFn, {
      runCmd: g.runCmd,
      since: "2026-01-01T00:00:00Z",
    });
    expect(first.filed).toHaveLength(2);
    const second = await run(fakeServer().fetchFn, {
      runCmd: g.runCmd,
      since: "2026-02-02T00:00:00Z",
    });
    expect(second.outcome).toBe("no_op");
  });

  /** Files the given rule/value pairs, all on line 1 of s1. */
  const matches = (...pairs: [string, string][]) =>
    fakeGitleaks((root) =>
      pairs.map(([RuleID, Secret]) => ({
        RuleID,
        Secret,
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 1,
      })),
    ).runCmd;

  it("cuts a matched value out of stored text, raw or escaped", async () => {
    const quoted = `${MATCHED}"q`;
    for (const [value, stored] of [
      [MATCHED, MATCHED],
      [quoted, quoted],
      // As gitleaks reads it from the file, and as the text it stands for.
      [JSON.stringify(quoted).slice(1, -1), quoted],
    ] as const) {
      const task = {
        id: "leak-open",
        status: "pending",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            rule: "github-pat",
            sessions: [`x-${stored}`],
            locations: [{ file: `/t/${stored}.jsonl`, line: 9 }],
            keys: [
              {
                kind: "k",
                source: stored,
                count: 1,
                example: `/t/${stored}:9`,
              },
            ],
          },
        },
      };
      const s = fakeServer([task], [], []);
      const r = await run(s.fetchFn, {
        runCmd: matches(["github-pat", value]),
      });
      expect(r.updated).toEqual(["leak-open"]);
      const body = JSON.stringify(s.patched);
      expect(body).toContain("[***]");
      expect(body).not.toContain(MATCHED);
    }
  });

  /** An open VAR_A task that a run updates, as its value is not held yet. */
  const openEnv = (leakPatrol: object) => ({
    id: "env-open",
    status: "pending",
    metadata: {
      leakPatrol: { agentId: "agent-1", envVar: "VAR_A", ...leakPatrol },
    },
  });

  it("cuts a matched value out of what an open env-var task stored", async () => {
    for (const [stored, hidden] of [
      [{ sessions: [`x-${MATCHED}`] }, { sessions: ["s2", "s1", "x-[***]"] }],
      [
        {
          lastSeen: "2026-02-28T00:00:00Z",
          locations: [{ file: `/t/${MATCHED}.jsonl`, line: 9 }],
        },
        { locations: [{ file: "/t/[***].jsonl", line: 9 }] },
      ],
      [{ sources: [`src ${MATCHED}`] }, { sources: ["other", "src [***]"] }],
      [{ notReplaced: [`t-${MATCHED}`] }, { notReplaced: ["t-[***]"] }],
    ]) {
      const s = fakeServer([openEnv(stored as object)], [], ["VAR_A"]);
      const r = await run(s.fetchFn, {
        runCmd: matches(["github-pat", MATCHED]),
      });
      expect(r.updated).toEqual(["env-open"]);
      expect(s.patched).toHaveLength(1);
      expect(meta(s.patched[0]?.body ?? {})).toMatchObject(hidden as object);
      expect(JSON.stringify(s.patched)).not.toContain(MATCHED);
    }
  });

  it("hides all quoted text of an env-var update or a new task a value spans", async () => {
    // Spans two listed sessions, so cleaning each one alone does not find it.
    const spanning = "zeta-sess, alpha-sess";
    const at = "2026-02-03T00:00:00Z";
    for (const id of ["zeta-sess", "alpha-sess"])
      writeFileSync(
        join(dir, "proj", `${id}.jsonl`),
        j({
          sessionId: id,
          timestamp: id === "zeta-sess" ? "2026-02-04T00:00:00Z" : at,
          message: SECRET_A,
        }),
      );
    const report = fakeGitleaks((root) =>
      ["zeta-sess", "alpha-sess"].map((id) => ({
        RuleID: "curl-auth-header",
        Secret: spanning,
        File: join(root, "proj", `${id}.jsonl`),
        StartLine: 1,
      })),
    ).runCmd;
    for (const open of [[], [openEnv({ sessions: ["old-session"] })]]) {
      const s = fakeServer(open, [], ["VAR_A"]);
      const r = await run(s.fetchFn, { runCmd: report });
      expect(r.updated).toHaveLength(open.length);
      expect(r.filed).toHaveLength(2 - open.length);
      for (const body of [...s.posted, ...s.patched.map((p) => p.body)]) {
        expect(JSON.stringify(body)).not.toContain(spanning);
        expect(JSON.stringify(body)).not.toContain("old-session");
        expect(new Set(meta(body).sessions)).toEqual(new Set(["[***]"]));
      }
    }
  });

  it("never cuts a matched value out of a fingerprint", async () => {
    const s = fakeServer([], [], ["VAR_A"]);
    await run(s.fetchFn, {
      runCmd: matches(
        ["curl-auth-header", printOf(SECRET_A).slice(0, 12)],
        ["curl-auth-header", printOf(MATCHED).slice(0, 12)],
        ["github-pat", MATCHED],
      ),
    });
    const prints = s.posted.map((p) => meta(p).fingerprints);
    expect(prints).toHaveLength(3);
    expect(prints[0]).toEqual([printOf(SECRET_A)]);
    expect(prints[2]).toEqual([printOf(MATCHED)]);
  });

  it("cuts a matched value out of newly filed tasks", async () => {
    const file = join(dir, "proj", `${MATCHED}.jsonl`);
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: `run-${MATCHED}`,
        timestamp: "2026-02-03T00:00:00Z",
        message: SECRET_A,
      }),
    );
    const s = fakeServer([], [], ["VAR_A"]);
    await run(s.fetchFn, {
      runCmd: fakeGitleaks(() => [
        { RuleID: "github-pat", Secret: MATCHED, File: file, StartLine: 1 },
      ]).runCmd,
    });
    expect(s.patched).toEqual([]);
    expect(s.posted.map((p) => meta(p).envVar ?? meta(p).rule)).toEqual([
      "VAR_A",
      "github-pat",
    ]);
    const [envVar, rule] = s.posted.map(meta);
    expect(envVar?.sessions[0]).toBe("run-[***]");
    expect(rule?.sessions).toEqual(["[***]"]);
    expect(rule?.locations[0].file).toBe(join(dir, "proj", "[***].jsonl"));
    for (const p of s.posted) {
      expect(p.description as string).toContain("[***]");
      expect(JSON.stringify(p)).not.toContain(MATCHED);
    }
  });

  it("cuts a matched value out of the agent name", async () => {
    const s = fakeServer();
    const f = ((url: string | URL | Request, init?: RequestInit) =>
      new URL(String(url)).pathname === "/agents/agent-1"
        ? Promise.resolve(
            new Response(JSON.stringify({ name: `Bot ${MATCHED}` })),
          )
        : s.fetchFn(url, init)) as typeof fetch;
    await run(f, { runCmd: matches(["github-pat", MATCHED]) });
    expect(s.posted).toHaveLength(3);
    for (const p of s.posted) expect(p.title).toContain("(Bot [***], agent-1)");
    expect(JSON.stringify(s.posted)).not.toContain(MATCHED);
  });

  it("still files every task when a matched value is an ordinary word", async () => {
    // Words from the metadata keys, the fixed text, the paths and a rule id.
    for (const word of [
      "sessionCount",
      "compromised",
      "leak-patrol",
      "github-pat",
    ]) {
      const s = fakeServer();
      await run(s.fetchFn, {
        runCmd: matches(["curl-auth-header", word], ["github-pat", MATCHED]),
      });
      expect(s.posted.map((p) => meta(p).envVar ?? meta(p).rule)).toEqual([
        "VAR_A",
        "VAR_B",
        "curl-auth-header",
        "github-pat",
      ]);
      expect(meta(s.posted[0] as Record<string, unknown>).sessionCount).toBe(2);
    }
  });

  it("hides all quoted text of only the task a matched value still shows in", async () => {
    // Spans two quoted parts, so cleaning each part alone does not find it.
    const spanning = "k-one, from src-one";
    const open = (id: string, rule: string, kind: string, source: string) => ({
      id,
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          rule,
          sessions: ["old-session"],
          keys: [{ kind, source, count: 1, example: "/t/old.jsonl:9" }],
        },
      },
    });
    const s = fakeServer(
      [
        open("leak-hit", "curl-auth-header", "k-one", "src-one"),
        open("leak-other", "github-pat", "k-two", "src-two"),
      ],
      [],
      ["VAR_A"],
    );
    const r = await run(s.fetchFn, {
      runCmd: matches(["curl-auth-header", spanning], ["github-pat", MATCHED]),
    });
    expect(r.updated).toEqual(["leak-hit", "leak-other"]);
    expect(r.filed).toHaveLength(1);
    const [hit, other] = s.patched.map((p) => JSON.stringify(p.body));
    expect(hit).not.toContain(spanning);
    expect(hit).not.toContain("old-session");
    expect(hit).toContain("- [***], from [***], ");
    expect(hit).toContain("curl-auth-header");
    expect(other).toContain("- k-two, from src-two, ");
    expect(other).toContain("old-session");
  });

  it("cuts a matched value under 8 characters out of quoted text", async () => {
    const short = "pw7Qz9x";
    const file = join(dir, "proj", `${short}.jsonl`);
    writeFileSync(file, JSON.stringify({ message: "x" }));
    const s = fakeServer([], [], []);
    await run(s.fetchFn, {
      runCmd: fakeGitleaks(() => [
        { RuleID: "curl-auth-header", Secret: short, File: file, StartLine: 1 },
      ]).runCmd,
    });
    expect(s.posted).toHaveLength(1);
    expect(JSON.stringify(s.posted)).not.toContain(short);
  });

  it("is a no-op that still counts drops when every match is dropped", async () => {
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, {
      runCmd: matches(
        ["aws-access-token", EXAMPLE],
        ["github-pat", PLACEHOLDER],
        ["github-pat", MASKED],
        ["gitlab-pat", MASKED],
      ),
    });
    expect(r.outcome).toBe("no_op");
    expect(r.metrics).toMatchObject({
      rules: 0,
      filed: 0,
      dropped: 4,
      dropped_example: 1,
      dropped_placeholder: 1,
      dropped_masked: 2,
    });
    expect(s.posted).toEqual([]);
    expect(s.patched).toEqual([]);
  });

  it("files a key under its specific rule when generic-api-key matches it too", async () => {
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, {
      runCmd: matches(["generic-api-key", MATCHED], ["github-pat", MATCHED]),
    });
    expect(s.posted.map((p) => meta(p).rule)).toEqual(["github-pat"]);
    expect(r.metrics.ignored).toBe(1);
  });

  it("skips the sweep on a gitleaks too old to report to stdout", async () => {
    const logs: string[] = [];
    const r = await run(fakeServer().fetchFn, {
      runCmd: (cmd: string, args: string[]) =>
        cmd === "gitleaks"
          ? { status: 0, stdout: "8.19.2\n" }
          : noGitleaks(cmd, args),
      log: (m: string) => logs.push(m),
    });
    expect(r.metrics.filed).toBe(2);
    expect(logs).toContain(
      "betterleaks not found on PATH; gitleaks 8.19.2 is older than 8.21.4; skipping the gitleaks sweep",
    );
  });
});

describe("runPatrol remembers judged keys", () => {
  type Row = Record<string, unknown> & { id: string; status: string };

  /** A task store that keeps what it is sent, in pages of `page`. */
  function store(secretKeys: string[] = [], page = 1000) {
    const rows: Row[] = [];
    const bodies: string[] = [];
    const base = fakeServer([], [], secretKeys);
    const fetchFn = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = new URL(String(url));
      if (u.pathname === "/tasks") {
        const at = Number(u.searchParams.get("cursor") ?? 0);
        return new Response(
          JSON.stringify({
            tasks: rows.slice(at, at + page),
            total: rows.length,
            nextCursor: at + page < rows.length ? String(at + page) : null,
          }),
        );
      }
      if (u.pathname.startsWith("/tasks")) {
        const sent = JSON.parse(String(init?.body));
        bodies.push(String(init?.body));
        if (init?.method === "POST") rows.push(...(sent as Row[]));
        else
          Object.assign(
            rows.find((r) => u.pathname === `/tasks/${r.id}`) as Row,
            sent,
          );
        return new Response("{}");
      }
      return base.fetchFn(url, init);
    }) as typeof fetch;
    return { fetchFn, rows, bodies };
  }
  const leak = (value: string) =>
    fakeGitleaks((root) => [
      {
        RuleID: "github-pat",
        Secret: value,
        File: join(root, "proj", "s1.jsonl"),
        StartLine: 1,
      },
    ]).runCmd;
  const later = () => new Date("2026-03-02T00:00:00Z");

  it("does not refile a closed key but files a new one of the same kind", async () => {
    for (const status of ["cancelled", "done"]) {
      const s = store();
      await run(s.fetchFn, { runCmd: leak(MATCHED) });
      expect(s.rows).toHaveLength(1);
      (s.rows[0] as Row).status = status;

      const again = await run(s.fetchFn, { runCmd: leak(MATCHED), now: later });
      expect(again.filed).toEqual([]);
      expect(again.updated).toEqual([]);
      expect(again.metrics).toMatchObject({ already_judged: 1, rules: 0 });
      expect(formatSummary(again)).toContain("1 already judged");

      const other = githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0");
      const next = await run(s.fetchFn, { runCmd: leak(other), now: later });
      expect(next.filed).toHaveLength(1);
      expect(s.bodies.join()).not.toContain(MATCHED);
      expect(s.bodies.join()).not.toContain(other);
    }
  });

  it("does not refile a closed private key that shows no characters", async () => {
    const armor = (edge: string) =>
      ["-----", edge, " PRIVATE KEY-----"].join("");
    const body = "Q7w2E9r4T1y6U3i8".repeat(4);
    const wrap = (inner: string) =>
      `${armor("BEGIN")}\n${inner}\n${armor("END")}`;
    for (const value of [
      wrap(`Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0F1E2D\n\n${body}`),
      wrap(`-${body}\n+${body}`),
      `${armor("BEGIN")} see ${wrap(body)}`,
      `${armor("BEGIN")} is the marker we look for - no key here`,
    ]) {
      const scanOf = (sessionId: string, timestamp: string) => {
        writeFileSync(
          join(dir, "proj", `${sessionId}.jsonl`),
          j({ sessionId, timestamp, message: value }),
        );
        return fakeGitleaks((root) => [
          {
            RuleID: "private-key",
            Secret: value,
            File: join(root, "proj", `${sessionId}.jsonl`),
            StartLine: 1,
          },
        ]).runCmd;
      };
      const s = store();
      await run(s.fetchFn, {
        runCmd: scanOf("s1", "2026-02-01T00:00:00Z"),
      });
      expect(s.rows).toHaveLength(1);
      const [filed] = (
        s.rows[0] as Row & { metadata: { leakPatrol: LeakMetadata } }
      ).metadata.leakPatrol.keys as NonNullable<LeakMetadata["keys"]>;
      expect(filed?.fingerprint).toBe(printOf(value));
      expect(filed?.last4).toBeUndefined();
      const text = s.bodies.join();
      expect(text).toContain("no characters can be shown safely");
      expect(text).not.toContain("undefined");
      expect(text).not.toContain(body.slice(0, 16));
      (s.rows[0] as Row).status = "done";

      const again = await run(s.fetchFn, {
        runCmd: scanOf("s2", "2026-03-01T00:00:00Z"),
        now: later,
      });
      expect(again.filed).toEqual([]);
      expect(again.updated).toEqual([]);
      expect(again.metrics).toMatchObject({ already_judged: 1, rules: 0 });
    }
  });

  it("refiles a closed env-var key still in settings and says so", async () => {
    const s = store(["VAR_A"]);
    await run(s.fetchFn);
    const first = s.rows[0] as Row;
    expect(
      (first.metadata as { leakPatrol: { fingerprints: string[] } }).leakPatrol
        .fingerprints,
    ).toEqual([printOf(SECRET_A)]);
    first.status = "done";
    const again = await run(s.fetchFn, { now: later });
    expect(again.filed).toHaveLength(1);
    expect(s.rows[1]?.description).toContain("not replaced");
    expect(s.rows[1]?.description).toContain(`\`${first.id}\``);

    // The refiled task now holds the key, so only its own metadata has the note.
    writeFileSync(
      join(dir, "proj", "s3.jsonl"),
      j({
        sessionId: "s3",
        timestamp: "2026-03-02T12:00:00Z",
        message: SECRET_A,
      }),
    );
    const refiled = s.rows[1] as Row;
    const r = await run(s.fetchFn, {
      now: () => new Date("2026-03-03T00:00:00Z"),
    });
    expect(r.updated).toEqual([refiled.id]);
    expect(refiled.description).toContain("Places (file:line): 3");
    expect(refiled.description).toContain("not replaced");
    expect(refiled.description).toContain(`\`${first.id}\``);
    expect(s.bodies.join()).not.toContain(SECRET_A);
  });

  it("updates an open env-var task once per new match", async () => {
    const s = store(["VAR_A"]);
    await run(s.fetchFn);
    const id = (s.rows[0] as Row).id;
    const rescan = await run(s.fetchFn, { now: later });
    expect(rescan.skipped).toEqual(["VAR_A"]);
    expect(s.bodies).toHaveLength(1);

    writeFileSync(
      join(dir, "proj", "s3.jsonl"),
      j({
        sessionId: "s3",
        timestamp: "2026-03-01T12:00:00Z",
        message: SECRET_A,
      }),
    );
    const r = await run(s.fetchFn, { now: later });
    expect(r.updated).toEqual([id]);
    const meta = (s.rows[0] as Row).metadata as {
      leakPatrol: Record<string, unknown>;
    };
    expect(meta.leakPatrol).toMatchObject({
      sessionCount: 3,
      locationCount: 3,
      sessions: ["s3", "s2", "s1"],
    });
    const d = (s.rows[0] as Row).description as string;
    expect(d).toContain("Places (file:line): 3");
    expect(d).toContain(`rotate-leaked-key ${id}`);
    expect((await run(s.fetchFn, { now: later })).updated).toEqual([]);
    expect(s.bodies.join()).not.toContain(SECRET_A);
  });

  const metaOf = (row: unknown) =>
    (row as { metadata: { leakPatrol: LeakMetadata } }).metadata.leakPatrol;

  it("counts matches without timestamps once, for env-var and rule tasks", async () => {
    const write = (id: string) =>
      writeFileSync(
        join(dir, "proj", `${id}.jsonl`),
        j({ sessionId: id, message: `${SECRET_A} ${MATCHED}` }),
      );
    const files = ["s1", "s2"];
    files.forEach(write);
    const runCmd = fakeGitleaks((root) =>
      files.map((id) => ({
        RuleID: "github-pat",
        Secret: MATCHED,
        File: join(root, "proj", `${id}.jsonl`),
        StartLine: 1,
      })),
    ).runCmd;
    const s = store(["VAR_A"]);
    const counts = () => s.rows.map((r) => metaOf(r).locationCount);
    expect((await run(s.fetchFn, { runCmd })).filed).toHaveLength(2);
    expect(counts()).toEqual([2, 2]);

    const again = await run(s.fetchFn, { runCmd, now: later });
    expect(again.skipped).toEqual(["VAR_A", "github-pat"]);
    expect(s.bodies).toHaveLength(1);
    expect(counts()).toEqual([2, 2]);

    // A new place is added once, and remembered by the update as well.
    files.push("s3");
    write("s3");
    const more = await run(s.fetchFn, { runCmd, now: later });
    expect(more.updated).toHaveLength(2);
    expect(counts()).toEqual([3, 3]);
    const last = await run(s.fetchFn, { runCmd, now: later });
    expect(last.updated).toEqual([]);
    expect(s.bodies).toHaveLength(3);
    expect(counts()).toEqual([3, 3]);
  });

  it("knows the places of every open task when there are several", async () => {
    const runCmd = leak(MATCHED);
    writeFileSync(
      join(dir, "proj", "s1.jsonl"),
      j({ sessionId: "s1", message: `${SECRET_A} ${MATCHED}` }),
    );
    writeFileSync(join(dir, "proj", "s2.jsonl"), "");
    const s = store(["VAR_A"]);
    await run(s.fetchFn, { runCmd });
    for (const row of [...s.rows])
      s.rows.push({
        ...row,
        id: `${row.id}-newer`,
        createdAt: "2026-03-01T12:00:00Z",
        metadata: { leakPatrol: { ...metaOf(row), locations: [] } },
      });
    const r = await run(s.fetchFn, { runCmd, now: later });
    expect(r.updated).toEqual([]);
    expect(r.skipped).toEqual(["VAR_A", "github-pat"]);
  });

  it("bounds an env-var update to the 20 newest but keeps every fingerprint", async () => {
    const old = Array.from({ length: 25 }, (_, i) => `${i}`.padStart(64, "0"));
    const s = store(["VAR_A"]);
    s.rows.push({
      id: "open",
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "VAR_A",
          lastSeen: "2026-02-28T00:00:00Z",
          sessionCount: 25,
          sessions: old.map((_, i) => `old-${i}`),
          locationCount: 25,
          locations: old.map((_, i) => ({ file: `old-${i}.jsonl`, line: 1 })),
          fingerprints: old,
        },
      },
    });
    const add = (from: number, count: number) => {
      for (let i = from; i < from + count; i++)
        writeFileSync(
          join(dir, "proj", `new-${i}.jsonl`),
          j({
            sessionId: `new-${i}`,
            timestamp: new Date(Date.UTC(2026, 2, 1, 1, i)).toISOString(),
            message: SECRET_A,
          }),
        );
    };
    const row = s.rows[0];
    const names = () => [
      metaOf(row).sessions,
      metaOf(row).locations?.map((l) => basename(l.file, ".jsonl")),
    ];
    add(0, 2);
    await run(s.fetchFn, { now: () => new Date("2026-03-01T01:10:00Z") });
    const mixed = [
      "new-1",
      "new-0",
      ...old.slice(0, 18).map((_, i) => `old-${i}`),
    ];
    expect(names()).toEqual([mixed, mixed]);
    expect(metaOf(row).fingerprints).toEqual([printOf(SECRET_A), ...old]);

    add(11, 25);
    await run(s.fetchFn, { now: later });
    const newest = Array.from({ length: 20 }, (_, i) => `new-${35 - i}`);
    expect(names()).toEqual([newest, newest]);
    expect(metaOf(row)).toMatchObject({ sessionCount: 52, locationCount: 52 });
  });

  it("adds a new value to a task filed before fingerprints, once", async () => {
    const s = store(["VAR_A"]);
    s.rows.push({
      id: "old",
      status: "blocked",
      createdAt: "2026-02-01T12:00:00Z",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "VAR_A",
          sessionCount: 1,
          sessions: ["s1"],
        },
      },
    });
    const r = await run(s.fetchFn);
    expect(r.updated).toEqual(["old"]);
    expect((s.rows[0] as Row).metadata).toMatchObject({
      leakPatrol: {
        sessionCount: 2,
        locationCount: 2,
        partialPlaces: true,
        fingerprints: [printOf(SECRET_A)],
      },
    });
    expect((s.rows[0] as Row).description).toContain("at least 2");
    expect((await run(s.fetchFn, { now: later })).skipped).toEqual(["VAR_A"]);
  });

  it("keeps the old value of a changed env var as judged", async () => {
    const s = store(["VAR_A"]);
    const write = (file: string, timestamp: string, message: string) =>
      writeFileSync(
        join(dir, "proj", file),
        j({ sessionId: file, timestamp, message }),
      );
    write("s1.jsonl", "2026-02-01T00:00:00Z", MATCHED);
    await run(s.fetchFn, { env: { ...ENV, VAR_A: MATCHED } });
    expect(s.rows).toHaveLength(1);
    const task = s.rows[0] as Row;

    write("s3.jsonl", "2026-03-01T12:00:00Z", SECRET_C);
    const changed = { ...ENV, VAR_A: SECRET_C };
    const r = await run(s.fetchFn, { env: changed, now: later });
    expect(r.updated).toEqual([task.id]);
    expect(task.metadata).toMatchObject({
      leakPatrol: { fingerprints: [printOf(SECRET_C), printOf(MATCHED)] },
    });

    task.status = "done";
    const again = await run(s.fetchFn, {
      env: changed,
      runCmd: leak(MATCHED),
      now: later,
    });
    expect(again.metrics).toMatchObject({ already_judged: 1, rules: 0 });
    expect(s.bodies.join()).not.toContain(MATCHED);
  });

  it("adds a value an open task lacks without counting its places again", async () => {
    const s = store(["VAR_A"]);
    s.rows.push({
      id: "open",
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "VAR_A",
          lastSeen: "2026-02-28T00:00:00Z",
          sessionCount: 2,
          sessions: ["s2", "s1"],
          locationCount: 2,
          fingerprints: [printOf(SECRET_C)],
        },
      },
    });
    const r = await run(s.fetchFn);
    expect(r.updated).toEqual(["open"]);
    expect((s.rows[0] as Row).metadata).toMatchObject({
      leakPatrol: {
        sessionCount: 2,
        locationCount: 2,
        fingerprints: [printOf(SECRET_A), printOf(SECRET_C)],
      },
    });
    expect((await run(s.fetchFn, { now: later })).skipped).toEqual(["VAR_A"]);
  });

  it("says a closed key in an open rule task was not replaced", async () => {
    const s = store(["VAR_C"]);
    const closed = (id: string, status: string, fingerprints: string[]) => ({
      id,
      status,
      metadata: {
        leakPatrol: { agentId: "agent-1", rule: "github-pat", fingerprints },
      },
    });
    s.rows.push(closed("was-done", "done", [printOf(MATCHED)]));
    s.rows.push(closed("still-open", "pending", []));
    const r = await run(s.fetchFn, {
      env: { ...ENV, VAR_C: MATCHED },
      runCmd: leak(MATCHED),
    });
    expect(r.updated).toEqual(["still-open"]);
    expect((s.rows[1] as Row).description).toContain("not replaced");
    expect((s.rows[1] as Row).description).toContain("`was-done`");
    expect(s.bodies.join()).not.toContain(MATCHED);
  });

  it("says a closed key in an open env-var task was not replaced", async () => {
    const s = store(["VAR_A"]);
    const held = (id: string, status: string, value: string) => ({
      id,
      status,
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "VAR_A",
          fingerprints: [printOf(value)],
        },
      },
    });
    s.rows.push(held("was-done", "done", SECRET_A));
    s.rows.push(held("still-open", "pending", SECRET_C));
    const r = await run(s.fetchFn);
    expect(r.updated).toEqual(["still-open"]);
    expect((s.rows[1] as Row).description).toContain("not replaced");
    expect((s.rows[1] as Row).description).toContain("`was-done`");
    expect(s.bodies.join()).not.toContain(SECRET_A);
  });

  it("reads every page before filing", async () => {
    const s = store([], 1);
    await run(s.fetchFn, { runCmd: leak(MATCHED) });
    (s.rows[0] as Row).status = "done";
    s.rows.unshift({ id: "x", status: "done", metadata: null });
    const r = await run(s.fetchFn, { runCmd: leak(MATCHED), now: later });
    expect(r.metrics.already_judged).toBe(1);
  });

  it("writes nothing when earlier tasks cannot be read in full", async () => {
    const respond =
      (body: unknown, status = 200) =>
      () =>
        new Response(JSON.stringify(body), { status });
    for (const [answer, error] of [
      [respond({}, 500), "GET /tasks -> 500"],
      [respond({}), "no task list"],
      [respond({ tasks: [], nextCursor: "same" }), "repeated cursor"],
      [respond({ tasks: [], nextCursor: 5 }), "unreadable cursor"],
      [respond({ tasks: [], nextCursor: "" }), "unreadable cursor"],
      [respond({ tasks: [], total: 2, nextCursor: null }), "0 of 2"],
      [
        respond({ tasks: [], total: 0, nextCursor: null, scopeDegraded: true }),
        "degraded agent scope",
      ],
    ] as const) {
      const s = fakeServer();
      const f = ((url: string | URL | Request, init?: RequestInit) =>
        new URL(String(url)).pathname === "/tasks"
          ? Promise.resolve(answer())
          : s.fetchFn(url, init)) as typeof fetch;
      await expect(run(f)).rejects.toThrow(error);
      expect(s.posted).toEqual([]);
      expect(s.patched).toEqual([]);
    }
  });

  it("asks for all statuses and only the fields it needs", async () => {
    const s = fakeServer();
    await run(s.fetchFn);
    expect(s.taskQueries).toHaveLength(1);
    expect(s.taskQueries[0]?.has("status")).toBe(false);
    expect(s.taskQueries[0]?.get("fields")).toBe("status,createdAt,metadata");
  });
});

describe("runPatrol credential coverage", () => {
  const PLAIN = ["synthetic", "delta", "Value", "7777788888"].join("-");
  const SIGN_IN = ["synthetic", "epsilon", "Value", "1231231231"].join("-");
  const b64 = (v: string) => Buffer.from(v).toString("base64");

  const transcript = (...messages: string[]) =>
    writeFileSync(
      join(dir, "proj", "s3.jsonl"),
      messages
        .map((message) =>
          j({ sessionId: "s3", timestamp: "2026-02-03T00:00:00Z", message }),
        )
        .join("\n"),
    );

  const byVar = (posted: Record<string, unknown>[], name: string) =>
    posted.find(
      (p) =>
        (p.metadata as { leakPatrol: { envVar: string } }).leakPatrol.envVar ===
        name,
    ) as { id: string; description: string } | undefined;

  it("files a task for an unflagged credential-named variable", async () => {
    transcript(`value ${PLAIN}`);
    const s = fakeServer([], [], [], undefined, ["SERVICE_TOKEN"]);
    const logs: string[] = [];
    const r = await run(s.fetchFn, {
      env: { ...ENV, SERVICE_TOKEN: PLAIN },
      log: (m: string) => logs.push(m),
    });
    const task = byVar(s.posted, "SERVICE_TOKEN");
    expect(task?.description).toContain(`rotate-leaked-key ${task?.id}`);
    const blob = JSON.stringify([s.posted, r, logs]);
    for (const v of [PLAIN, b64(PLAIN)]) expect(blob).not.toContain(v);
  });

  it("files nothing for placeholders, URLs, identifiers and short values", async () => {
    const env = {
      ...ENV,
      VAR_A: undefined,
      VAR_B: undefined,
      VAR_C: undefined,
      BROKERED_TOKEN: "broker-managed:some-org",
      CALLBACK_TOKEN: "https://svc.test/synthetic/callback",
      SERVICE_KEY_ID: "synthetic-identifier-1234567890",
      SHORT_SECRET: "ab12",
    };
    transcript(
      env.BROKERED_TOKEN,
      env.CALLBACK_TOKEN,
      env.SERVICE_KEY_ID,
      env.SHORT_SECRET,
    );
    const s = fakeServer([], [], []);
    const r = await run(s.fetchFn, { env });
    expect(r.outcome).toBe("no_op");
    expect(r.metrics.secrets_scanned).toBe(0);
    expect(s.posted).toEqual([]);
  });

  it("covers a sign-in value held only by a parent process", async () => {
    transcript(`auth ${SIGN_IN}`, `enc ${b64(SIGN_IN)}`);
    const s = fakeServer([], [], []);
    const logs: string[] = [];
    const r = await run(s.fetchFn, {
      ancestorEnv: () => ({ CLAUDE_CODE_OAUTH_TOKEN: SIGN_IN }),
      log: (m: string) => logs.push(m),
    });
    const task = byVar(s.posted, "CLAUDE_CODE_OAUTH_TOKEN");
    const d = task?.description as string;
    expect(d).toContain("**Model sign-in** card");
    expect(d).toContain("Settings > Secrets");
    expect(d).toContain("`rotate-leaked-key` does not apply");
    expect(d).not.toContain(`rotate-leaked-key ${task?.id}`);
    const blob = JSON.stringify([s.posted, r, logs]);
    for (const v of [SIGN_IN, b64(SIGN_IN)]) expect(blob).not.toContain(v);
  });

  it("prefers the process value over a parent process value", async () => {
    transcript(`auth ${SIGN_IN}`);
    const s = fakeServer([], [], []);
    await run(s.fetchFn, {
      env: { ...ENV, ANTHROPIC_API_KEY: PLAIN },
      ancestorEnv: () => ({ ANTHROPIC_API_KEY: SIGN_IN }),
    });
    expect(byVar(s.posted, "ANTHROPIC_API_KEY")).toBeUndefined();
  });

  it("updates an open task with the steps for where the value is held now", async () => {
    transcript(`value ${PLAIN}`);
    const s = fakeServer(
      [
        {
          id: "t9",
          status: "pending",
          metadata: {
            leakPatrol: { agentId: "agent-1", envVar: "SERVICE_TOKEN" },
          },
        },
      ],
      [],
      [],
    );
    const r = await run(s.fetchFn, { env: { ...ENV, SERVICE_TOKEN: PLAIN } });
    expect(r.updated).toContain("t9");
    const d = s.patched.find((p) => p.path === "/tasks/t9")?.body
      .description as string;
    expect(d).toContain("Settings > Secrets");
    expect(d).toContain("`rotate-leaked-key` does not apply");
    expect(d).not.toContain("rotate-leaked-key t9");
  });

  const stepsForExposed = (d: string, id: string) => {
    expect(d).toContain("secrets store");
    expect(d).toContain("Connections tab");
    expect(d).toContain("Settings > Secrets");
    expect(d).toContain("Do not set an env var named `GADGET_VALUE`");
    expect(d).toContain("`rotate-leaked-key` does not apply");
    expect(d).not.toContain(`rotate-leaked-key ${id}`);
  };

  it("files a task for an exposed secret whatever its name", async () => {
    transcript(`value ${PLAIN}`, `enc ${b64(PLAIN)}`);
    // With and without an env var of the same name.
    for (const envNames of [[], ["GADGET_VALUE"]]) {
      const s = fakeServer([], [], [], undefined, envNames, ["GADGET_VALUE"]);
      const logs: string[] = [];
      const r = await run(s.fetchFn, {
        env: { ...ENV, GADGET_VALUE: PLAIN },
        log: (m: string) => logs.push(m),
      });
      const task = byVar(s.posted, "GADGET_VALUE");
      stepsForExposed(task?.description as string, task?.id as string);
      expect(task).toMatchObject({
        metadata: { leakPatrol: { exposed: true } },
      });
      const blob = JSON.stringify([s.posted, r, logs]);
      for (const v of [PLAIN, b64(PLAIN), encodeURIComponent(PLAIN)])
        expect(blob).not.toContain(v);
    }
  });

  it("ignores that name when the platform sends no exposed field", async () => {
    transcript(`value ${PLAIN}`);
    const s = fakeServer([], [], [], undefined, []);
    const r = await run(s.fetchFn, { env: { ...ENV, GADGET_VALUE: PLAIN } });
    expect(byVar(s.posted, "GADGET_VALUE")).toBeUndefined();
    expect(r.outcome).toBe("no_op");
  });

  it("updates an open task with the steps for an exposed secret", async () => {
    transcript(`value ${PLAIN}`);
    const s = fakeServer(
      [
        {
          id: "t9",
          status: "pending",
          metadata: {
            leakPatrol: { agentId: "agent-1", envVar: "GADGET_VALUE" },
          },
        },
      ],
      [],
      [],
      undefined,
      ["GADGET_VALUE"],
      ["GADGET_VALUE"],
    );
    const r = await run(s.fetchFn, { env: { ...ENV, GADGET_VALUE: PLAIN } });
    expect(r.updated).toContain("t9");
    stepsForExposed(
      s.patched.find((p) => p.path === "/tasks/t9")?.body.description as string,
      "t9",
    );
  });

  it("logs the covered variable names, sorted, without values", async () => {
    const s = fakeServer([], [], ["VAR_B", "VAR_A"]);
    const logs: string[] = [];
    await run(s.fetchFn, {
      env: { ...ENV, VAR_C: undefined, ANTHROPIC_API_KEY: SIGN_IN },
      log: (m: string) => logs.push(m),
    });
    expect(logs).toContain(
      "env-var scan covers 3 variable(s): ANTHROPIC_API_KEY, VAR_A, VAR_B",
    );
    for (const v of [SIGN_IN, SECRET_A, SECRET_B])
      expect(logs.join("\n")).not.toContain(v);
  });
});

describe("runPatrol cut-off and name-matched keys", () => {
  const generated = (prefix: string) =>
    `${prefix}${randomBytes(60).toString("hex")}`.slice(0, 100);
  const own = generated("k7");
  const old = generated("q3");
  const env = { ...ENV, OWN_TOKEN: own, GONE_TOKEN: "broker-managed" };
  const keys = ["OWN_TOKEN", "GONE_TOKEN"];
  const write = (...messages: string[]) => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    writeFileSync(
      join(dir, "proj", "c.jsonl"),
      messages
        .map((message) =>
          j({ sessionId: "c", timestamp: "2026-02-01T00:00:00Z", message }),
        )
        .join("\n"),
    );
  };
  const patrol = async (tasks: unknown[] = []) => {
    const s = fakeServer(tasks, [], keys);
    const logs: string[] = [];
    const r = await run(s.fetchFn, { env, log: (m: string) => logs.push(m) });
    const blob = JSON.stringify([s.posted, s.patched, r, logs]);
    for (const value of [own, old])
      for (let at = 0; at + 16 <= value.length; at++)
        expect(blob).not.toContain(value.slice(at, at + 16));
    return { ...s, r };
  };
  const meta = (p: Record<string, unknown> | undefined) =>
    (p as { metadata: { leakPatrol: LeakMetadata } }).metadata.leakPatrol;

  it("keeps the complete match's last 4 when a later match is cut off", async () => {
    write(own.slice(0, 70));
    const { patched } = await patrol([
      {
        id: "t1",
        status: "pending",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            envVar: "OWN_TOKEN",
            lastSeen: "2026-01-01T00:00:00Z",
            fingerprints: [printOf(own)],
          },
        },
      },
    ]);
    expect(patched).toHaveLength(1);
    expect(meta(patched[0]?.body).missing).toBeNull();
    expect(patched[0]?.body.description).toContain(
      `ends in \`${own.slice(-4)}\``,
    );
  });

  /** An open task recording `stored` of the current value. */
  const openTask = (stored: Partial<LeakMetadata>) => ({
    id: "t1",
    status: "pending",
    metadata: {
      leakPatrol: {
        agentId: "agent-1",
        envVar: "OWN_TOKEN",
        lastSeen: "2026-01-01T00:00:00Z",
        fingerprints: [printOf(own)],
        ...stored,
      },
    },
  });

  it("does not take a recorded piece or name match for a complete one", async () => {
    write(own.slice(0, 70));
    for (const stored of [
      { missing: 40, last4: own.slice(56, 60) },
      { byName: true },
    ]) {
      const { patched } = await patrol([openTask(stored)]);
      expect(patched).toHaveLength(1);
      expect(meta(patched[0]?.body).missing).toBe(30);
      expect(meta(patched[0]?.body).last4).toBe(own.slice(66, 70));
      expect(meta(patched[0]?.body).byName).toBeNull();
      const text = patched[0]?.body.description;
      expect(text).toContain(`ends in \`${own.slice(66, 70)}\``);
      expect(text).not.toContain(own.slice(-4));
    }
  });

  it("keeps the longest piece when a later run finds less of the key", async () => {
    write(own.slice(0, 70));
    const first = await patrol();
    const filed = meta(first.posted[0]);
    for (const later of [`OWN_TOKEN=${old}`, own.slice(0, 60)]) {
      write(later);
      const { patched } = await patrol([
        openTask({ ...filed, lastSeen: "2026-01-01T00:00:00Z", locations: [] }),
      ]);
      expect(patched).toHaveLength(1);
      expect(meta(patched[0]?.body).missing).toBe(30);
      expect(meta(patched[0]?.body).last4).toBe(own.slice(66, 70));
      expect(meta(patched[0]?.body).byName).toBeNull();
      const text = patched[0]?.body.description;
      expect(text).toContain("30 characters short");
      expect(text).toContain(`ends in \`${own.slice(66, 70)}\``);
    }
  });

  it("drops a recorded piece of a value that was since replaced", async () => {
    write(own.slice(0, 60));
    const { patched } = await patrol([
      openTask({
        fingerprints: [printOf(old)],
        missing: 30,
        last4: old.slice(66, 70),
      }),
    ]);
    expect(meta(patched[0]?.body).missing).toBe(40);
    expect(meta(patched[0]?.body).last4).toBe(own.slice(56, 60));
  });

  it("files one complete task when a piece and the whole value are found", async () => {
    write(own.slice(0, 70), own);
    const { posted } = await patrol();
    expect(posted).toHaveLength(1);
    expect("missing" in meta(posted[0]) || "byName" in meta(posted[0])).toBe(
      false,
    );
    expect(posted[0]?.description).toContain(`ends in \`${own.slice(-4)}\``);
  });

  it("removes the cut-off and by-name marks once a complete match is found", async () => {
    write(own);
    const stored = {
      agentId: "agent-1",
      envVar: "OWN_TOKEN",
      lastSeen: "2026-01-01T00:00:00Z",
      fingerprints: [printOf(own)],
      missing: 30,
      last4: own.slice(66, 70),
      byName: true,
    };
    const { patched } = await patrol([
      { id: "t1", status: "pending", metadata: { leakPatrol: stored } },
    ]);
    // As the store applies it: an omitted key stays.
    const merged = mergePatch(
      { leakPatrol: stored },
      patched[0]?.body.metadata,
    ) as { leakPatrol: LeakMetadata };
    expect("missing" in merged.leakPatrol).toBe(false);
    expect("last4" in merged.leakPatrol).toBe(false);
    expect("byName" in merged.leakPatrol).toBe(false);
  });

  it("does not take a complete match of a replaced value for the current one", async () => {
    write(`OWN_TOKEN=${old}`);
    const { patched } = await patrol([
      {
        id: "t1",
        status: "pending",
        metadata: {
          leakPatrol: {
            agentId: "agent-1",
            envVar: "OWN_TOKEN",
            lastSeen: "2026-01-01T00:00:00Z",
            fingerprints: [printOf(old)],
          },
        },
      },
    ]);
    expect(patched).toHaveLength(1);
    expect(meta(patched[0]?.body).fingerprints).toEqual([printOf(old)]);
    expect(meta(patched[0]?.body).byName).toBe(true);
    const text = patched[0]?.body.description;
    expect(text).toContain(`ends in \`${old.slice(-4)}\``);
    expect(text).not.toContain(own.slice(-4));
  });

  it("files the env-var task of each name", async () => {
    write(`OWN_TOKEN=${own}`.slice(0, 80), `"GONE_TOKEN": "${old}"`);
    const { posted } = await patrol();
    expect(posted.map((p) => meta(p).envVar)).toEqual([
      "GONE_TOKEN",
      "OWN_TOKEN",
    ]);
    const [gone, cut] = posted;
    expect(meta(gone).byName).toBe(true);
    expect(meta(gone).fingerprints).toEqual([printOf(old)]);
    expect(gone?.description).toContain(`ends in \`${old.slice(-4)}\``);
    expect(meta(cut).missing).toBe(30);
    expect(meta(cut).fingerprints).toEqual([
      printOf(own),
      printOf(own.slice(0, 70)),
    ]);
    expect(cut?.description).toContain(`ends in \`${own.slice(66, 70)}\``);
    expect(cut?.description).not.toContain(own.slice(-4));
  });

  it("finds a value next to its name when every credential is brokered", async () => {
    write(`GONE_TOKEN=${old}`);
    const { fetchFn, posted } = fakeServer([], [], ["GONE_TOKEN"]);
    const r = await run(fetchFn, {
      env: { ...ENV, GONE_TOKEN: "broker-managed" },
    });
    expect(r.metrics.secrets_scanned).toBe(0);
    expect(posted).toHaveLength(1);
    expect(meta(posted[0]).envVar).toBe("GONE_TOKEN");
    expect(meta(posted[0]).byName).toBe(true);
    expect(JSON.stringify([posted, r])).not.toContain(old);
  });

  it("does not file a judged value found next to its name", async () => {
    write(`GONE_TOKEN=${old}`);
    for (const status of ["done", "cancelled"]) {
      const { posted, patched, r } = await patrol([
        {
          id: "t1",
          status,
          metadata: {
            leakPatrol: {
              agentId: "agent-1",
              envVar: "GONE_TOKEN",
              fingerprints: [printOf(old)],
            },
          },
        },
      ]);
      expect([posted, patched]).toEqual([[], []]);
      expect(r.metrics.already_judged).toBe(1);
      expect(r.metrics.leaked).toBe(0);
    }
  });

  it("files a cut-off piece of a live key again after its task was closed", async () => {
    const piece = own.slice(0, 70);
    write(piece);
    for (const status of ["done", "cancelled"]) {
      const { posted, patched, r } = await patrol([
        {
          ...openTask({ fingerprints: [printOf(own), printOf(piece)] }),
          status,
        },
      ]);
      expect(patched).toEqual([]);
      expect(posted).toHaveLength(1);
      expect(meta(posted[0]).missing).toBe(30);
      expect(r.metrics.already_judged).toBe(0);
    }
  });

  it("updates an open task once with a value found next to its name", async () => {
    write(`GONE_TOKEN=${old}`);
    const task = (fingerprints: string[]) => ({
      id: "t1",
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "GONE_TOKEN",
          lastSeen: "2026-02-28T00:00:00Z",
          fingerprints,
        },
      },
    });
    const first = await patrol([task([])]);
    expect(first.patched).toHaveLength(1);
    expect(meta(first.patched[0]?.body).fingerprints).toEqual([printOf(old)]);
    const again = await patrol([task([printOf(old)])]);
    expect(again.patched).toEqual([]);
    expect(again.r.skipped).toEqual(["GONE_TOKEN"]);
  });

  it("keeps a found value out of text a task quotes", async () => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    writeFileSync(
      join(dir, "proj", "c.jsonl"),
      j({ sessionId: old, message: `GONE_TOKEN=${old}` }),
    );
    const { posted } = await patrol();
    expect(posted).toHaveLength(1);
  });

  it("refuses to post a body that holds a piece of a value", async () => {
    write("x");
    writeFileSync(
      join(dir, "proj", "c.jsonl"),
      j({ sessionId: own.slice(20, 80), message: "x" }),
    );
    await expect(
      run(fakeServer([], [], keys).fetchFn, { env }),
    ).rejects.toThrow("refusing to post: payload contains a secret value");
  });
});

describe("runPatrol evidence and verdict", () => {
  const OWN = ["Zq7Rv2Kd9", "Wm4Xt6Bn1", "Yp8Lc3Hs5"].join("");
  const OTHER = githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0");
  const command = `curl -H "Authorization: Bearer ${OWN}" -H "X-Api-Key: ${OTHER}" "https://${OWN.toLowerCase()}.example.com:8443/p?k=${OTHER}"`;

  const write = () => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    const file = join(dir, "proj", "e.jsonl");
    writeFileSync(
      file,
      j({
        type: "assistant",
        sessionId: "e",
        timestamp: "2026-02-01T00:00:00Z",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command } },
          ],
        },
      }),
    );
    return file;
  };
  const meta = (p: Record<string, unknown> | undefined) =>
    (p as { metadata: { leakPatrol: LeakMetadata } }).metadata.leakPatrol;

  it("states facts for two secrets on one line and quotes neither", async () => {
    const file = write();
    const s = fakeServer([], [], ["OWN_TOKEN"]);
    const logs: string[] = [];
    const r = await run(s.fetchFn, {
      env: { ...ENV, OWN_TOKEN: OWN },
      runCmd: fakeGitleaks(() => [
        { RuleID: "github-pat", Secret: OTHER, File: file, StartLine: 1 },
      ]).runCmd,
      log: (m: string) => logs.push(m),
    });

    expect(s.posted).toHaveLength(2);
    const [own, rule] = s.posted;
    expect(meta(own).facts).toEqual({
      programs: ["curl"],
      names: ["Authorization"],
      destinations: ["public host"],
      length: OWN.length,
      look: "random-looking",
      inUse: "yes",
    });
    expect(meta(rule).keys?.[0]?.facts).toEqual({
      programs: ["curl"],
      names: ["X-API-Key"],
      destinations: ["public host"],
      length: OTHER.length,
      look: "random-looking",
      // The broker holds credentials here, so this one could be any of them.
      inUse: "not known",
    });
    for (const p of s.posted) {
      expect(p.hitl).toBe(true);
      expect(p.description as string).toContain("Verdict: real debt");
      expect(p.description as string).toContain("Recommendation: ");
      expect(p.acceptanceCriteria as string[]).not.toEqual([]);
    }

    const everything = JSON.stringify([s.posted, r, logs]).toLowerCase();
    for (const v of [OWN, OTHER])
      for (let at = 0; at + 8 <= v.length; at++)
        expect(everything).not.toContain(v.slice(at, at + 8).toLowerCase());
    // No transcript text beyond the facts.
    for (const t of ["curl -h", "bearer", ":8443", "/p?k="])
      expect(everything).not.toContain(t);
  });

  it("marks a brokered credential not known and updates an older task", async () => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    writeFileSync(
      join(dir, "proj", "e.jsonl"),
      j({
        sessionId: "e",
        timestamp: "2026-02-01T00:00:00Z",
        message: `GONE_TOKEN=${OWN}`,
      }),
    );
    const s = fakeServer(
      [
        {
          id: "t1",
          status: "pending",
          metadata: {
            leakPatrol: { agentId: "agent-1", envVar: "GONE_TOKEN" },
          },
        },
      ],
      [],
      ["GONE_TOKEN"],
    );
    await run(s.fetchFn, { env: { ...ENV, GONE_TOKEN: "broker-managed" } });
    const body = s.patched[0]?.body as Record<string, unknown>;
    expect(meta(body).facts?.inUse).toBe("not known");
    expect(body.description as string).toContain("still in use: not known");
    expect(body.title).toBe(
      "Revoke leaked key: value found beside GONE_TOKEN (agent-1)",
    );
    expect(body.description as string).toContain(
      "3. Only if `GONE_TOKEN` stopped working, mint a replacement",
    );
    expect(body.acceptanceCriteria as string[]).not.toEqual([]);
  });

  it("marks a replaced value no, and clears facts that no longer apply", async () => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    writeFileSync(
      join(dir, "proj", "e.jsonl"),
      j({
        sessionId: "e",
        timestamp: "2026-02-01T00:00:00Z",
        message: `OWN_TOKEN=${OWN}`,
      }),
    );
    const stored = {
      agentId: "agent-1",
      envVar: "OWN_TOKEN",
      notReplaced: ["t0"],
      facts: {
        programs: ["git"],
        names: [],
        destinations: ["this machine"],
        missing: 9,
        inUse: "yes",
      },
    };
    const s = fakeServer(
      [{ id: "t1", status: "pending", metadata: { leakPatrol: stored } }],
      [],
      ["OWN_TOKEN"],
    );
    await run(s.fetchFn, { env: { ...ENV, OWN_TOKEN: SECRET_C } });
    const merged = mergePatch(
      { leakPatrol: stored },
      s.patched[0]?.body.metadata,
    ) as { leakPatrol: LeakMetadata };
    const body = s.patched[0]?.body;
    expect(body?.title).toBe(
      "Revoke leaked key: value found beside OWN_TOKEN (agent-1)",
    );
    expect(body?.description).toContain("Do not replace `OWN_TOKEN`");
    // That line is of a value the settings hold, which this one is not.
    expect(body?.description).not.toContain("was not replaced: it is still");
    expect(merged.leakPatrol.facts).toEqual({
      programs: ["git"],
      names: ["OWN_TOKEN"],
      destinations: ["this machine"],
      length: OWN.length,
      look: "random-looking",
      inUse: "no",
    });
  });

  const line = (content: unknown) => {
    rmSync(join(dir, "proj"), { recursive: true, force: true });
    mkdirSync(join(dir, "proj"));
    const file = join(dir, "proj", "e.jsonl");
    writeFileSync(
      file,
      j({
        sessionId: "e",
        timestamp: "2026-02-01T00:00:00Z",
        message: { content },
      }),
    );
    return file;
  };

  it("hides a host holding a value only an ignored rule matched", async () => {
    const word = "Kp4Wm9Zt2Q";
    const file = line(`${OWN} https://${word.toLowerCase()}.example.com/`);
    const s = fakeServer([], [], ["OWN_TOKEN"]);
    await run(s.fetchFn, {
      env: { ...ENV, OWN_TOKEN: OWN },
      runCmd: fakeGitleaks(() => [
        { RuleID: "generic-api-key", Secret: word, File: file, StartLine: 1 },
      ]).runCmd,
    });
    expect(meta(s.posted[0]).facts?.destinations).toEqual(["public host"]);
  });

  it("hides a host holding part of a value found beside a name", async () => {
    const part = OWN.slice(0, 12).toLowerCase();
    line(`OWN_TOKEN=${OWN} https://${part}.example.com/`);
    const s = fakeServer([], [], ["OWN_TOKEN"]);
    await run(s.fetchFn, { env: { ...ENV, OWN_TOKEN: SECRET_C } });
    expect(meta(s.posted[0]).byName).toBe(true);
    expect(meta(s.posted[0]).facts?.destinations).toEqual(["public host"]);
  });

  it("says yes for a replaced value another setting still holds", async () => {
    line(`OWN_TOKEN=${OWN}`);
    const s = fakeServer([], [], ["OWN_TOKEN"]);
    await run(s.fetchFn, {
      env: {
        ...ENV,
        OWN_TOKEN: SECRET_C,
        SERVICE_URL: `https://u:${OWN}@a.test`,
      },
    });
    expect(meta(s.posted[0]).byName).toBe(true);
    expect(meta(s.posted[0]).facts?.inUse).toBe("yes");
    // OWN_TOKEN holds another value, so it is not the one to replace.
    const text = s.posted[0]?.description as string;
    expect(text).toContain(
      "Recommendation: replace the found value now in `SERVICE_URL` with the Human steps below because the agent still uses it there",
    );
    expect(text).toContain(
      "1. Mint a replacement for the value held in `SERVICE_URL`",
    );
    expect(text).toContain("   - `SERVICE_URL`: where it is set");
    expect(text).not.toContain("replace `OWN_TOKEN` now");
    expect(text).not.toContain("Mint a replacement for `OWN_TOKEN`");
    expect(text).not.toContain("Run `rotate-leaked-key");
    expect(s.posted[0]?.acceptanceCriteria).toContain(
      "The agent works with the new value in `SERVICE_URL`.",
    );
  });

  it("measures a compound value's advice by its secret part", async () => {
    const value = `https://user:${OWN}@service.example.com/some/long/path`;
    const around = value.length - OWN.length;
    const advice = async (short: number, tasks: unknown[] = []) => {
      line(`user:${OWN.slice(0, OWN.length - short)}`);
      const s = fakeServer(tasks, [], ["OWN_TOKEN"]);
      await run(s.fetchFn, { env: { ...ENV, OWN_TOKEN: value } });
      const body = s.posted[0] ?? s.patched[0]?.body;
      expect(meta(body).missing).toBe(around + Math.min(short, 3));
      return body?.description as string;
    };
    const complete = await advice(0);
    expect(complete).toContain("the secret part was found complete");
    expect(complete).toContain("Key: the complete secret part was found");
    expect(complete).not.toContain("guessing");
    expect(await advice(3)).toContain(
      "guessing the other 3 characters is practical",
    );
    // A longer piece an open task recorded counts the same way.
    const open = {
      id: "t1",
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "OWN_TOKEN",
          fingerprints: [printOf(value)],
          missing: around + 3,
        },
      },
    };
    expect(await advice(8, [open])).toContain(
      "guessing the other 3 characters is practical",
    );
  });

  it("checks the hosts open tasks stored again", async () => {
    const file = line(`${OWN} ${OTHER}`);
    const host = `${OWN.slice(0, 10).toLowerCase()}.example.com`;
    const facts = {
      programs: ["curl"],
      names: [],
      destinations: [host],
      inUse: "yes",
    };
    const open = (id: string, leakPatrol: object) => ({
      id,
      status: "pending",
      metadata: { leakPatrol: { agentId: "agent-1", ...leakPatrol } },
    });
    const s = fakeServer(
      [
        open("t1", { envVar: "OWN_TOKEN", facts }),
        open("t2", {
          rule: "github-pat",
          keys: [
            {
              kind: "GitHub personal access token",
              source: "message",
              count: 1,
              example: "s0.jsonl:1",
              facts,
            },
          ],
        }),
      ],
      [],
      ["OWN_TOKEN"],
    );
    await run(s.fetchFn, {
      env: { ...ENV, OWN_TOKEN: OWN },
      runCmd: fakeGitleaks(() => [
        { RuleID: "github-pat", Secret: OTHER, File: file, StartLine: 1 },
      ]).runCmd,
    });
    const bodyOf = (id: string) =>
      meta(s.patched.find((p) => p.path === `/tasks/${id}`)?.body);
    expect(bodyOf("t1").facts?.destinations).toEqual(["public host"]);
    // The new key on the open rule task has facts of its own.
    expect(bodyOf("t2").keys?.[0]?.facts).toEqual({
      programs: ["other"],
      names: [],
      destinations: ["none seen"],
      length: OTHER.length,
      look: "random-looking",
      inUse: "not known",
    });
    expect(bodyOf("t2").keys?.[1]?.facts?.destinations).toEqual([
      "public host",
    ]);
    expect(JSON.stringify(s.patched)).not.toContain(host);
  });

  it("ties a gitleaks key to the credential name beside it", async () => {
    const file = line(`SERVICE_TOKEN=${OTHER}`);
    const s = fakeServer([], [], ["SERVICE_TOKEN"]);
    await run(s.fetchFn, {
      env: { ...ENV, SERVICE_TOKEN: SECRET_C },
      runCmd: fakeGitleaks(() => [
        { RuleID: "github-pat", Secret: OTHER, File: file, StartLine: 1 },
      ]).runCmd,
    });
    const rule = s.posted.find((p) => meta(p).rule);
    expect(meta(rule).keys?.[0]?.facts).toMatchObject({
      names: ["SERVICE_TOKEN"],
      inUse: "no",
    });
  });

  it("names a header given as structured tool input", async () => {
    line([
      {
        type: "tool_use",
        id: "t1",
        name: "WebFetch",
        input: { headers: { authorization: `Bearer ${OWN}` } },
      },
    ]);
    const s = fakeServer([], [], ["OWN_TOKEN"]);
    await run(s.fetchFn, { env: { ...ENV, OWN_TOKEN: OWN } });
    expect(meta(s.posted[0]).facts?.names).toEqual(["Authorization"]);
  });

  it("does not call a key unused while a flagged value cannot be read", async () => {
    const file = line(`X-Api-Key: ${OTHER}`);
    const s = fakeServer([], [], ["HIDDEN_ONE"]);
    await run(s.fetchFn, {
      env: {
        ...ENV,
        SHIPWRIGHT_AGENT_API_KEY: "synthetic-agent-Key-0000011111",
        SHIPWRIGHT_TASK_STORE_TOKEN: "synthetic-store-Key-2222233333",
      },
      runCmd: fakeGitleaks(() => [
        { RuleID: "github-pat", Secret: OTHER, File: file, StartLine: 1 },
      ]).runCmd,
    });
    const rule = s.posted.find((p) => meta(p).rule);
    expect(meta(rule).keys?.[0]?.facts?.inUse).toBe("not known");
  });
});

describe("runPatrol pinned Action commits", () => {
  const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
  const pinned = sha("pinned");
  const elsewhere = sha("elsewhere");
  const historic = sha("historic");
  const quoted = sha("quoted");
  const sg = "sourcegraph-access-token";

  it("drops a pinned commit id and files every other one", async () => {
    const repo = join(dir, "repo");
    const workflows = join(repo, ".github", "workflows");
    mkdirSync(workflows, { recursive: true });
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repo, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
    const ci = join(workflows, "ci.yml");
    const workflow = (oid: string, extra = "") =>
      `jobs:\n  x:\n    steps:\n      - uses: acme/setup@${oid} # v1\n${extra}`;
    git("init", "-q");
    writeFileSync(ci, workflow(historic));
    git("add", ".");
    git("commit", "-qm", "old pin");
    writeFileSync(ci, workflow(pinned, `env:\n  REF: ${elsewhere}\n`));

    const rows: [string, string, string][] = [
      [sg, pinned, `sourcegraph ${pinned}`],
      [sg, elsewhere, `sourcegraph ${elsewhere}`],
      [sg, historic, `sourcegraph ${historic}`],
      [sg, quoted, `uses: acme/setup@${quoted}`],
      ["some-other-rule", pinned, `other ${pinned}`],
    ];
    const proj = join(dir, "pins");
    mkdirSync(proj);
    const file = join(proj, "pins.jsonl");
    writeFileSync(
      file,
      rows.map((r) => j({ sessionId: "pins", message: r[2] })).join("\n"),
    );
    const s = fakeServer();
    const logs: string[] = [];
    const { runCmd, calls } = fakeGitleaks(() =>
      rows.map(([RuleID, Secret], i) => ({
        RuleID,
        Secret,
        File: file,
        StartLine: i + 1,
      })),
    );
    const r = await run(s.fetchFn, {
      projectsDir: proj,
      repoDirs: () => [repo],
      runCmd,
      log: (m: string) => logs.push(m),
    });

    expect(r.metrics).toMatchObject({ dropped: 1, dropped_git_object: 1 });
    const filed = s.posted.flatMap((p) =>
      (
        p.metadata as { leakPatrol: { locations: { line: number }[] } }
      ).leakPatrol.locations.map((l) => l.line),
    );
    // The other rule's match of the pinned value is on line 5.
    expect(filed.sort()).toEqual([2, 3, 4, 5]);
    const everything = JSON.stringify([s.posted, r, calls]) + logs.join("\n");
    for (const v of [pinned, elsewhere, historic, quoted])
      expect(everything).not.toContain(v);
  });
});
