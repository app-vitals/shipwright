/**
 * Integration tests for agent-readiness-scorer.ts — a fixture repo on disk,
 * recorded GitHub and task-store responses served through injected doubles,
 * and an injected Clock. The scorer must post one ReadinessSnapshot and one
 * RepoCronRun, queue no tasks and modify no repo file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  dirReader,
  ghSettingsClient,
  runScorer,
  slotFromTaskId,
  scoreRepo,
  taskStoreClients,
} from "./agent-readiness-scorer.ts";
import type { RecorderDeps } from "./cron-run-recorder.ts";
import type {
  BranchInfo,
  BranchRule,
  CronRun,
  CronTask,
  DetectorDeps,
  PatrolFinding,
  SystemCron,
} from "./readiness-api-detectors.ts";
import {
  AccessError,
  detectDefaultBranchProtected,
} from "./readiness-api-detectors.ts";
import {
  computeLevel,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_OWNERS,
} from "./readiness-catalogue.ts";

const REPO = "acme/widgets";
const SHA = "9fceb02d0ae598e95dc970b74767f19372d61af8";
const NOW = "2026-11-28T00:00:00.000Z";
const clock = { now: () => new Date(NOW) };
const fixtures = join(import.meta.dir, "test-helpers/fixtures/readiness");
const load = <T>(name: string): T =>
  JSON.parse(readFileSync(join(fixtures, name), "utf8")) as T;

let root: string;
const put = (rel: string, content: string) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};

/** A small Node repo that clears Level 1 but not Level 2. */
function fixtureRepo(): void {
  put("README.md", "# widgets\n");
  put(
    "package.json",
    JSON.stringify({
      name: "widgets",
      scripts: { lint: "biome lint .", test: "bun test" },
      devDependencies: { "@biomejs/biome": "1", typescript: "5" },
    }),
  );
  put("biome.json", "{}");
  put("tsconfig.json", "{}");
  put("src/index.ts", "export const a = 1;\n");
  put("src/index.test.ts", "import {} from 'bun:test';\n");
}

function snapshotFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p] = `${statSync(p).mtimeMs}:${readFileSync(p, "utf8")}`;
    }
  };
  walk(dir);
  return out;
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

function recorded() {
  const calls: Call[] = [];
  const runs = load<CronRun[]>("cron-runs.json");
  const findings = load<PatrolFinding[]>("patrol-findings.json");
  const crons = load<SystemCron[]>("system-crons.json");
  const tasks =
    load<(CronTask & { originRef: string; repo: string })[]>("cron-tasks.json");
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname + u.search, body });
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status });
    const cronId = u.searchParams.get("cronId");
    const repo = u.searchParams.get("repo");
    if (method === "POST") return json({ id: "x" }, 201);
    if (u.pathname === "/cron-runs/latest") {
      const hit = runs
        .filter((r) => r.cronId === cronId && r.repo === repo)
        .filter((r) => r.outcome !== "failed")
        .at(-1);
      return hit ? json(hit) : json({ error: "none" }, 404);
    }
    if (u.pathname === "/cron-runs") {
      const hits = runs.filter((r) => r.cronId === cronId && r.repo === repo);
      return json({ runs: hits.reverse(), nextCursor: null });
    }
    if (u.pathname === "/patrol-findings") {
      const status = u.searchParams.get("status");
      const severity = u.searchParams.get("severity");
      const olderThan = u.searchParams.get("olderThan");
      return json({
        findings: findings.filter(
          (f) =>
            f.cronId === cronId &&
            f.repo === repo &&
            (!status || f.status === status) &&
            (!severity || f.detail?.severity === severity) &&
            (!olderThan || Date.parse(f.firstSeen) < Date.parse(olderThan)),
        ),
        nextCursor: null,
      });
    }
    if (u.pathname === "/tasks") {
      const ref = u.searchParams.get("originRef");
      return json({
        tasks: tasks.filter((t) => t.originRef === ref && t.repo === repo),
      });
    }
    if (u.pathname === "/system-crons") return json({ systemCrons: crons });
    return json({ error: "unexpected" }, 500);
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function detectorDeps(fetchFn: typeof fetch): DetectorDeps {
  const branch: BranchInfo = load("github-branch-classic-required-ci.json");
  const rules: BranchRule[] = [];
  const { taskStore, systemCrons } = taskStoreClients({
    fetchFn,
    baseUrl: "http://store",
    token: "t",
  });
  return {
    clock,
    taskStore,
    systemCrons,
    github: {
      getDefaultBranch: async () => "main",
      getBranch: async () => branch,
      getBranchRules: async () => rules,
      listCompletedRuns: async () => [],
      listRunJobs: async () => [],
      listMergedPulls: async () => [],
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "readiness-scorer-"));
  fixtureRepo();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scoreRepo", () => {
  test("produces the expected level and per-check results", async () => {
    const { fetchFn } = recorded();
    const score = await scoreRepo(REPO, dirReader(root), detectorDeps(fetchFn));
    expect(score.checks).toHaveLength(READINESS_CATALOGUE.length);
    const byId = Object.fromEntries(score.checks.map((c) => [c.id, c]));
    expect(byId["readme-present"]).toMatchObject({
      id: "readme-present",
      level: 1,
      result: "pass",
      owner: "docs-freshness",
    });
    expect(byId["linter-configured"].result).toBe("pass");
    expect(byId["unit-tests-exist"].result).toBe("pass");
    expect(byId["default-branch-protected"].result).toBe("pass");
    expect(byId["docs-fresh"].result).toBe("pass");
    expect(byId["codeowners-present"].result).toBe("fail");
    expect(byId["agent-instructions-present"].result).toBe("fail");
    // Level 1 passes, Level 2 does not.
    expect(score.level).toBe(1);
    expect(score.passing + score.failing).toBeLessThanOrEqual(
      score.checks.length,
    );
    expect(score.failing).toBe(
      score.checks.filter((c) => c.result === "fail").length,
    );
    expect(score.level).toBe(
      computeLevel(
        Object.fromEntries(score.checks.map((c) => [c.id, c.result])),
      ),
    );
  });

  test("cve-scan-ci has a detector; a check whose detector has not shipped is n/a with a reason and does not lower the level", async () => {
    const { fetchFn } = recorded();
    const score = await scoreRepo(REPO, dirReader(root), detectorDeps(fetchFn));
    const byId = Object.fromEntries(score.checks.map((c) => [c.id, c]));
    expect(byId["cve-scan-ci"]?.reason).not.toBe("detector not yet available");
    expect(["pass", "fail"]).toContain(byId["cve-scan-ci"]?.result);
    // The self-maintaining checks now have detectors, so no interim n/a.
    expect(byId["docs-freshness-self-maintaining"]).toMatchObject({
      result: "pass",
    });
    expect(byId["owner-crons-running"]).toBeUndefined();
  });

  test("a data-reading check is n/a 'cron off' when its cron is disabled or out of scope; the self-maintaining check fails", async () => {
    const { fetchFn } = recorded();
    const deps = detectorDeps(fetchFn);
    const crons = load<SystemCron[]>("system-crons.json").map((c) =>
      c.id === "entropy-patrol"
        ? { ...c, enabled: false }
        : c.id === "test-readiness"
          ? { ...c, repos: ["acme/other"] }
          : c,
    );
    deps.systemCrons = { list: async () => crons };
    const score = await scoreRepo(REPO, dirReader(root), deps);
    const byId = Object.fromEntries(score.checks.map((c) => [c.id, c]));
    for (const id of ["no-high-entropy-findings", "test-suite-speed-budget"]) {
      expect(byId[id]).toMatchObject({ result: "n/a", reason: "cron off" });
    }
    for (const id of [
      "entropy-patrol-self-maintaining",
      "test-readiness-self-maintaining",
    ]) {
      expect(byId[id]).toMatchObject({ result: "fail", reason: "cron off" });
    }
    // A cron that is on keeps its detector result.
    expect(byId["docs-fresh"].result).toBe("pass");
    expect(byId["docs-freshness-self-maintaining"].result).toBe("pass");
  });

  test("the run-record checks are n/a 'cron off' when their cron is off", async () => {
    const { fetchFn } = recorded();
    const deps = detectorDeps(fetchFn);
    const crons = load<SystemCron[]>("system-crons.json").map((c) =>
      c.id === "entropy-patrol"
        ? { ...c, enabled: false }
        : c.id === "duplication-patrol"
          ? { ...c, repoScope: "selected" as const, repos: ["acme/other"] }
          : c,
    );
    deps.systemCrons = { list: async () => crons };
    const score = await scoreRepo(REPO, dirReader(root), deps);
    const byId = Object.fromEntries(score.checks.map((c) => [c.id, c]));
    for (const id of ["no-high-entropy-findings", "patrol-coverage"]) {
      expect(byId[id]).toMatchObject({ result: "n/a", reason: "cron off" });
    }
  });

  test("a failing source makes its checks unknown instead of throwing", async () => {
    const { fetchFn } = recorded();
    const deps = detectorDeps(fetchFn);
    deps.github.getDefaultBranch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const score = await scoreRepo(REPO, dirReader(root), deps);
    expect(
      score.checks.find((c) => c.id === "default-branch-protected")?.result,
    ).toBe("unknown");
  });
});

describe("taskStoreClients.systemCrons", () => {
  test("list sends accountId when configured", async () => {
    const urls: string[] = [];
    const fetchFn = (async (u: string) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ systemCrons: [] }));
    }) as unknown as typeof fetch;
    const { systemCrons } = taskStoreClients({
      fetchFn,
      baseUrl: "http://store",
      token: "t",
      accountId: "acct-1",
    });
    await systemCrons.list();
    expect(urls).toEqual(["http://store/system-crons?accountId=acct-1"]);
  });
});

describe("taskStoreClients.listFindings", () => {
  test("puts severity and olderThan on the request URL", async () => {
    const { calls, fetchFn } = recorded();
    const { taskStore } = taskStoreClients({
      fetchFn,
      baseUrl: "http://store",
      token: "t",
    });
    await taskStore.listFindings({
      cronId: "security-patrol",
      repo: REPO,
      status: "open",
      severity: "critical",
      olderThan: "2026-11-01T00:00:00.000Z",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toContain(
      "severity=critical&olderThan=2026-11-01T00%3A00%3A00.000Z",
    );
  });
});

describe("taskStoreClients.newestRun", () => {
  const client = (status: number, body: unknown) => {
    const urls: URL[] = [];
    const auth: (string | null)[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      urls.push(new URL(String(input)));
      auth.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    const { taskStore } = taskStoreClients({
      fetchFn,
      baseUrl: "http://store",
      token: "t",
    });
    return { taskStore, urls, auth };
  };

  test("GETs a one-run /cron-runs page and returns the first run", async () => {
    const runs = [{ outcome: "failed" }];
    const { taskStore, urls, auth } = client(200, { runs, nextCursor: null });
    const out = await taskStore.newestRun("entropy-patrol", REPO);
    expect(out?.outcome).toBe("failed");
    expect(urls).toHaveLength(1);
    expect(urls[0]?.pathname).toBe("/cron-runs");
    expect(Object.fromEntries(urls[0]?.searchParams ?? [])).toEqual({
      cronId: "entropy-patrol",
      repo: REPO,
      limit: "1",
    });
    expect(auth).toEqual(["Bearer t"]);
  });

  test("returns null when the cron never ran", async () => {
    const { taskStore } = client(200, { runs: [], nextCursor: null });
    expect(await taskStore.newestRun("entropy-patrol", REPO)).toBeNull();
  });

  for (const status of [401, 403]) {
    test(`throws AccessError on ${status}`, async () => {
      const { taskStore } = client(status, { error: "no" });
      await expect(
        taskStore.newestRun("entropy-patrol", REPO),
      ).rejects.toThrow(AccessError);
    });
  }
});

describe("taskStoreClients.listCronTasks", () => {
  test("asks for open tasks only and follows nextCursor across pages", async () => {
    const pages: Record<
      string,
      { tasks: CronTask[]; nextCursor: string | null }
    > = {
      "": {
        tasks: [{ id: "T-1", status: "pending", createdAt: "2026-01-01" }],
        nextCursor: "c/2",
      },
      "c/2": {
        tasks: [{ id: "T-2", status: "blocked", createdAt: "2025-01-01" }],
        nextCursor: null,
      },
    };
    const urls: URL[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const u = new URL(String(input));
      urls.push(u);
      const page = pages[u.searchParams.get("cursor") ?? ""];
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const { taskStore } = taskStoreClients({
      fetchFn,
      baseUrl: "http://store",
      token: "t",
    });
    const tasks = await taskStore.listCronTasks("docs-freshness", REPO);
    expect(tasks.map((t) => t.id)).toEqual(["T-1", "T-2"]);
    expect(urls).toHaveLength(2);
    for (const u of urls) {
      expect(u.pathname).toBe("/tasks");
      expect(u.searchParams.get("state")).toBe("open");
      expect(u.searchParams.get("originKind")).toBe("cron");
      expect(u.searchParams.get("originRef")).toBe("docs-freshness");
      expect(u.searchParams.get("repo")).toBe(REPO);
    }
    expect(urls[0].searchParams.get("cursor")).toBeNull();
    expect(urls[1].searchParams.get("cursor")).toBe("c/2");
  });
});

describe("ghSettingsClient (recorded GitHub responses)", () => {
  type Reply = { status: number; body: unknown };
  const scenario = (branch: Reply, rules: Reply) => {
    const paths: string[] = [];
    const client = ghSettingsClient((path) => {
      paths.push(path);
      if (path === `repos/${REPO}`)
        return { status: 200, body: { default_branch: "main" } };
      if (path === `repos/${REPO}/branches/main`) return branch;
      if (path === `repos/${REPO}/rules/branches/main`) return rules;
      return { status: 404, body: null };
    });
    return {
      paths,
      run: () =>
        detectDefaultBranchProtected(REPO, {
          ...detectorDeps(recorded().fetchFn),
          github: client,
        }),
    };
  };
  const ok = (name: string): Reply => ({ status: 200, body: load(name) });
  const noRules: Reply = { status: 200, body: [] };

  test("ruleset-only passes", async () => {
    const s = scenario(
      ok("github-branch-ruleset-only.json"),
      ok("github-rules-required-ci.json"),
    );
    expect((await s.run()).result).toBe("pass");
    expect(s.paths.some((p) => p.includes("/protection"))).toBe(false);
  });
  test("classic-only passes", async () => {
    const s = scenario(ok("github-branch-classic-required-ci.json"), noRules);
    expect((await s.run()).result).toBe("pass");
    expect(s.paths.some((p) => p.includes("/protection"))).toBe(false);
  });
  test("unprotected fails with a reason", async () => {
    const s = scenario(ok("github-branch-unprotected.json"), noRules);
    const r = await s.run();
    expect(r.result).toBe("fail");
    expect(r.reason.length).toBeGreaterThan(0);
    expect(s.paths.some((p) => p.includes("/protection"))).toBe(false);
  });
  test("unreadable (403) is unknown with a reason", async () => {
    const s = scenario(
      { status: 403, body: { message: "Forbidden" } },
      noRules,
    );
    const r = await s.run();
    expect(r.result).toBe("unknown");
    expect(r.reason).toContain("403");
    expect(s.paths.some((p) => p.includes("/protection"))).toBe(false);
  });
  test("unreadable rules (500) is unknown", async () => {
    const s = scenario(ok("github-branch-unprotected.json"), {
      status: 500,
      body: null,
    });
    expect((await s.run()).result).toBe("unknown");
  });
});

describe("ghSettingsClient.listRunJobs", () => {
  test("reads every page of a run's jobs", async () => {
    const job = (name: string, conclusion: string) => ({ name, conclusion });
    const pages = [
      Array.from({ length: 100 }, (_, i) => job(`e2e (${i})`, "success")),
      [job("e2e (100)", "failure")],
    ];
    const paths: string[] = [];
    const client = ghSettingsClient((path) => {
      paths.push(path);
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      return { status: 200, body: { jobs: pages[page - 1] ?? [] } };
    });
    const jobs = await client.listRunJobs(REPO, 902);
    expect(jobs).toHaveLength(101);
    expect(jobs.at(-1)).toMatchObject({ conclusion: "failure" });
    expect(paths).toEqual([
      `repos/${REPO}/actions/runs/902/jobs?per_page=100&page=1`,
      `repos/${REPO}/actions/runs/902/jobs?per_page=100&page=2`,
    ]);
  });
});

describe("ghSettingsClient (gh child process)", () => {
  const PATH = process.env.PATH;
  afterEach(() => {
    process.env.PATH = PATH;
  });
  /** Put a `gh` on PATH that replies 200 with one pull padded to `bytes`. */
  const fakeGh = (bytes: number) => {
    put(
      "bin/gh",
      `#!/bin/sh
printf 'HTTP/2.0 200 OK\\r\\n\\r\\n[{"merged_at":"2026-11-01T00:00:00Z","head":{"sha":"${SHA}"},"body":"'
head -c ${bytes} /dev/zero | tr '\\0' a
printf '"}]'
`,
    );
    chmodSync(join(root, "bin/gh"), 0o755);
    process.env.PATH = `${join(root, "bin")}:${PATH}`;
  };

  test("reads a reply larger than the 1 MiB default output limit", async () => {
    fakeGh(2 * 1024 * 1024);
    expect(await ghSettingsClient().listMergedPulls(REPO, "main")).toEqual([
      SHA,
    ]);
  });

  test("a reply cut off at the output limit reports the cause, not HTTP 200", async () => {
    fakeGh(65 * 1024 * 1024);
    await expect(
      ghSettingsClient().listMergedPulls(REPO, "main"),
    ).rejects.toThrow(
      /^gh api repos\/acme\/widgets\/pulls\S* failed: .*ENOBUFS/,
    );
  });
});

describe("runScorer", () => {
  function recorderDeps(fetchFn: typeof fetch): RecorderDeps {
    return {
      fetchFn,
      clock,
      baseUrl: "http://store",
      token: "t",
      readFile: () => null,
      deleteFile: () => {},
      log: () => {},
    };
  }

  test("admin token: accountId rides the snapshot and run POST bodies", async () => {
    const { calls, fetchFn } = recorded();
    await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectorDeps(fetchFn),
      recorderDeps: { ...recorderDeps(fetchFn), accountId: "acct-1" },
    });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.path)).toEqual(
      expect.arrayContaining(["/readiness-snapshots", "/cron-runs"]),
    );
    expect(posts.every((p) => p.body?.accountId === "acct-1")).toBe(true);
  });

  test("agent token: no accountId on any POST body", async () => {
    const { calls, fetchFn } = recorded();
    await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectorDeps(fetchFn),
      recorderDeps: recorderDeps(fetchFn),
    });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every((p) => !("accountId" in (p.body ?? {})))).toBe(true);
  });

  test("CLI: admin token with no account fails before any store call", () => {
    const r = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "agent-readiness-scorer.ts"),
        "--repo",
        REPO,
        "--root",
        root,
        "--commit",
        SHA,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:9",
          SHIPWRIGHT_TASK_STORE_TOKEN: "admin-token",
        },
      },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain("SHIPWRIGHT_ACCOUNT_ID");
  });

  test("the run record carries one finite level_<cron_id> metric per cron", async () => {
    const { calls, fetchFn } = recorded();
    await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectorDeps(fetchFn),
      recorderDeps: recorderDeps(fetchFn),
    });
    const run = calls.find(
      (c) => c.method === "POST" && c.path === "/cron-runs",
    )?.body;
    const metrics = run?.metrics as Record<string, number>;
    const keys = READINESS_OWNERS.map((o) => `level_${o.replaceAll("-", "_")}`);
    expect(keys).toContain("level_docs_freshness");
    for (const k of keys) {
      expect(Number.isFinite(metrics[k])).toBe(true);
    }
    expect(Object.keys(metrics).filter((k) => k.startsWith("level_"))).toEqual(
      expect.arrayContaining(keys),
    );
  });

  test("posts one snapshot and one run, queues no tasks, touches no repo file", async () => {
    const { calls, fetchFn } = recorded();
    const before = snapshotFiles(root);
    const score = await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectorDeps(fetchFn),
      recorderDeps: recorderDeps(fetchFn),
    });
    if (!score) throw new Error("expected a score");
    expect(snapshotFiles(root)).toEqual(before);

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.path.split("?")[0]).sort()).toEqual([
      "/cron-runs",
      "/readiness-snapshots",
    ]);
    expect(posts.some((p) => p.path.startsWith("/tasks"))).toBe(false);

    const snap = posts.find((p) => p.path === "/readiness-snapshots")?.body;
    expect(snap).toMatchObject({
      repo: REPO,
      commitSha: SHA,
      level: score.level,
      passing: score.passing,
      failing: score.failing,
      catalogueVersion: String(READINESS_CATALOGUE_VERSION),
    });
    expect(((snap?.checks ?? []) as unknown[] | undefined)?.length).toBe(
      READINESS_CATALOGUE.length,
    );

    const run = posts.find((p) => p.path === "/cron-runs")?.body;
    expect(run).toMatchObject({
      cronId: "agent-readiness",
      repo: REPO,
      commitSha: SHA,
      outcome: "ok",
      metrics: {
        level: score.level,
        checks_passing: score.passing,
        checks_failing: score.failing,
        checks_unknown: score.unknown,
      },
    });
    for (const v of Object.values(run?.metrics as Record<string, number>)) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  test("records how the repo has adopted the pattern defaults on the run", async () => {
    put(
      ".shipwright/patterns/off.yml",
      "id: shipwright/layering\ndisabled: no data layer\n",
    );
    put(
      ".shipwright/patterns/scope.yml",
      "id: scope\nextends: shipwright/required-scope-argument\n",
    );
    const metricsOfRun = async () => {
      const { calls, fetchFn } = recorded();
      await runScorer({
        repo: REPO,
        commitSha: SHA,
        reader: dirReader(root),
        detectorDeps: detectorDeps(fetchFn),
        recorderDeps: recorderDeps(fetchFn),
      });
      return calls.find((c) => c.method === "POST" && c.path === "/cron-runs")
        ?.body?.metrics as Record<string, number>;
    };
    expect(await metricsOfRun()).toMatchObject({
      pattern_defaults_on: 1,
      pattern_defaults_extended: 1,
      pattern_defaults_disabled: 1,
    });

    // Patterns that do not load record no counts, not zeros.
    put(".shipwright/patterns/bad.yml", "id: bad\n");
    const metrics = await metricsOfRun();
    expect(
      Object.keys(metrics).filter((k) => k.startsWith("pattern_")),
    ).toEqual([]);
  });

  test("links the run to its task and slot", async () => {
    const { calls, fetchFn } = recorded();
    const taskId = `SC-agent-readiness-20261128T000000Z-acme-${REPO.split("/")[1]}`;
    await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectorDeps(fetchFn),
      recorderDeps: recorderDeps(fetchFn),
      taskId,
      scheduledFor: slotFromTaskId(taskId),
    });
    const run = calls.find((c) => c.path === "/cron-runs")?.body;
    expect(run).toMatchObject({
      taskId,
      scheduledFor: "2026-11-28T00:00:00Z",
    });
  });

  test("records no_op and posts no snapshot for a repo no owning cron covers", async () => {
    const { calls, fetchFn } = recorded();
    const score = await runScorer({
      repo: "acme/unscoped",
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: {
        ...detectorDeps(fetchFn),
        systemCrons: {
          list: async () => [
            {
              id: "security-patrol",
              enabled: true,
              repoScope: "selected",
              repos: ["acme/widgets"],
            },
            // agent-readiness itself does not count as an owner.
            {
              id: "agent-readiness",
              enabled: true,
              repoScope: "all",
              repos: [],
            },
          ],
        },
      },
      recorderDeps: recorderDeps(fetchFn),
    });
    expect(score).toBeNull();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.path)).toEqual(["/cron-runs"]);
    expect(posts[0].body).toMatchObject({ outcome: "no_op", metrics: {} });
  });

  test("records a failed run when the snapshot post is rejected", async () => {
    const rec = recorded();
    const failing = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (
        init?.method === "POST" &&
        String(url).endsWith("/readiness-snapshots")
      ) {
        rec.calls.push({ method: "POST", path: "/readiness-snapshots" });
        return new Response("{}", { status: 400 });
      }
      return rec.fetchFn(url, init);
    }) as unknown as typeof fetch;
    await expect(
      runScorer({
        repo: REPO,
        commitSha: SHA,
        reader: dirReader(root),
        detectorDeps: detectorDeps(failing),
        recorderDeps: recorderDeps(failing),
      }),
    ).rejects.toThrow(/readiness-snapshots/);
    const run = rec.calls.find((c) => c.path === "/cron-runs");
    expect(run?.body?.outcome).toBe("failed");
  });

  describe("access failures abort the run", () => {
  for (const status of [401, 403]) {
    test(`HTTP ${status} from GET /system-crons fails the run, naming endpoint and status`, async () => {
      const rec = recorded();
      const denied = (async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        if (new URL(String(url)).pathname === "/system-crons") {
          return new Response("{}", { status });
        }
        return rec.fetchFn(url, init);
      }) as unknown as typeof fetch;
      await expect(
        runScorer({
          repo: REPO,
          commitSha: SHA,
          reader: dirReader(root),
          detectorDeps: detectorDeps(denied),
          recorderDeps: recorderDeps(rec.fetchFn),
        }),
      ).rejects.toThrow(new RegExp(`GET /system-crons.*HTTP ${status}`));
      expect(rec.calls.some((c) => c.path === "/readiness-snapshots")).toBe(
        false,
      );
    });
  }

  test("a 403 from a detector's task-store read is not downgraded to unknown", async () => {
    const rec = recorded();
    const denied = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname === "/patrol-findings") {
        return new Response("{}", { status: 403 });
      }
      return rec.fetchFn(url, init);
    }) as unknown as typeof fetch;
    await expect(
      runScorer({
        repo: REPO,
        commitSha: SHA,
        reader: dirReader(root),
        detectorDeps: detectorDeps(denied),
        recorderDeps: recorderDeps(rec.fetchFn),
      }),
    ).rejects.toThrow(/HTTP 403/);
  });

  test("a non-access error (500) from GET /system-crons still fails the run without being swallowed", async () => {
    const rec = recorded();
    const broken = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname === "/system-crons") {
        return new Response("{}", { status: 500 });
      }
      return rec.fetchFn(url, init);
    }) as unknown as typeof fetch;
    await expect(
      runScorer({
        repo: REPO,
        commitSha: SHA,
        reader: dirReader(root),
        detectorDeps: detectorDeps(broken),
        recorderDeps: recorderDeps(rec.fetchFn),
      }),
    ).rejects.toThrow(/HTTP 500/);
  });
});
});

describe("check reasons and unknown results", () => {
  const recorderFor = (fetchFn: typeof fetch): RecorderDeps => ({
    fetchFn,
    clock,
    baseUrl: "http://store",
    token: "t",
    readFile: () => null,
    deleteFile: () => {},
    log: () => {},
  });
  const GH_CHECK = "default-branch-protected";
  const throwingGithub = (deps: DetectorDeps, clk = clock): DetectorDeps => ({
    ...deps,
    clock: clk,
    github: {
      ...deps.github,
      getDefaultBranch: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  });
  /** Store double that also serves the repo's previous snapshot. */
  function withPrevious(
    previous: Record<string, unknown>[] | null,
  ): ReturnType<typeof recorded> {
    const rec = recorded();
    const inner = rec.fetchFn;
    const fetchFn = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = new URL(String(url));
      if (u.pathname === "/readiness-snapshots/latest") {
        return new Response(
          JSON.stringify({
            snapshots: previous
              ? [{ repo: REPO, commitSha: "prev", checks: previous }]
              : [],
          }),
          { status: 200 },
        );
      }
      return inner(url, init);
    }) as unknown as typeof fetch;
    return { calls: rec.calls, fetchFn };
  }
  const prevCheck = (over: Record<string, unknown>) => ({
    id: GH_CHECK,
    level: 2,
    owner: "security-patrol",
    reason: "earlier",
    ...over,
  });
  const run = async (
    rec: ReturnType<typeof recorded>,
    clk: { now: () => Date },
  ) => {
    const detectors = throwingGithub(detectorDeps(rec.fetchFn), clk);
    const score = await runScorer({
      repo: REPO,
      commitSha: SHA,
      reader: dirReader(root),
      detectorDeps: detectors,
      recorderDeps: { ...recorderFor(rec.fetchFn), clock: clk },
    });
    if (!score) throw new Error("expected a score");
    const snap = rec.calls.find(
      (c) => c.path === "/readiness-snapshots" && c.method === "POST",
    )?.body;
    return { score, snap };
  };

  test("a posted snapshot has a non-empty reason on every check", async () => {
    const rec = withPrevious(null);
    const { snap } = await run(rec, clock);
    const checks = snap?.checks as { id: string; reason?: string }[];
    expect(checks).toHaveLength(READINESS_CATALOGUE.length);
    for (const c of checks) expect(c.reason?.trim().length).toBeGreaterThan(0);
  });

  test("a throwing GitHub client makes its check unknown, keeping the previous result", async () => {
    const rec = withPrevious([prevCheck({ result: "pass" })]);
    const { score, snap } = await run(rec, clock);
    const c = ((snap?.checks ?? []) as Record<string, unknown>[]).find(
      (x) => x.id === GH_CHECK,
    );
    expect(c).toMatchObject({
      result: "unknown",
      lastResult: "pass",
      unknownSince: NOW,
    });
    expect(String(c?.reason)).toContain("ECONNREFUSED");
    // Held at its previous pass: not failing, still passing.
    expect(score.checks.find((x) => x.id === GH_CHECK)?.result).toBe("unknown");
    const noPrevious = await run(withPrevious(null), clock);
    expect(score.failing).toBe(noPrevious.score.failing - 1);
    expect(score.passing).toBe(noPrevious.score.passing + 1);
  });

  test("an unknown carried from the previous snapshot keeps its unknownSince and last result", async () => {
    const since = "2026-11-25T00:00:00.000Z";
    const rec = withPrevious([
      prevCheck({ result: "unknown", lastResult: "pass", unknownSince: since }),
    ]);
    const { snap } = await run(rec, clock);
    const c = ((snap?.checks ?? []) as Record<string, unknown>[]).find(
      (x) => x.id === GH_CHECK,
    );
    expect(c).toMatchObject({ lastResult: "pass", unknownSince: since });
  });

  test("counts as failing in a run more than 7 days after unknownSince", async () => {
    const since = "2026-11-25T00:00:00.000Z";
    const rec = withPrevious([
      prevCheck({ result: "unknown", lastResult: "pass", unknownSince: since }),
    ]);
    const within = await run(rec, {
      now: () => new Date("2026-12-02T00:00:00.000Z"),
    });
    const after = await run(
      withPrevious([
        prevCheck({
          result: "unknown",
          lastResult: "pass",
          unknownSince: since,
        }),
      ]),
      { now: () => new Date("2026-12-02T00:00:01.000Z") },
    );
    expect(after.score.failing).toBe(within.score.failing + 1);
    expect(after.score.passing).toBe(within.score.passing - 1);
  });

  test("counts as failing immediately when there is no previous result", async () => {
    const withNone = await run(withPrevious(null), clock);
    const heldPass = await run(
      withPrevious([prevCheck({ result: "pass" })]),
      clock,
    );
    expect(withNone.score.failing).toBe(heldPass.score.failing + 1);
    const c = ((withNone.snap?.checks ?? []) as Record<string, unknown>[]).find(
      (x) => x.id === GH_CHECK,
    );
    expect(c?.result).toBe("unknown");
    expect(c?.lastResult).toBeUndefined();
  });
});
