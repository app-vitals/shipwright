#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/agent-readiness-scorer.ts
 *
 * Deterministic agent-readiness scorer (RDY-2.3). Runs every file-based
 * detector (readiness-detectors.ts) and every GitHub / task-store detector
 * (readiness-api-detectors.ts) for one repo, computes the level with
 * computeLevel (readiness-catalogue.ts), posts one ReadinessSnapshot and
 * records one RepoCronRun (cron-run-recorder.ts; outcome ok, metrics level / checks_passing /
 * checks_failing / checks_unknown, and the adoption of the shipped pattern
 * defaults as pattern_defaults_on / _extended / _disabled, omitted when the
 * repo's patterns do not load). A repo no owning cron is enabled for is not
 * scored: the run is recorded `no_op` and no snapshot is posted.
 *
 * No model judgment, no clock reads (injected), no repo writes, no tasks: the
 * only side effects are the two task-store POSTs. Detection failures never
 * throw; a source that cannot be reached makes its checks `unknown` (never
 * `fail`). An unknown check keeps its last result from the repo's previous
 * snapshot and counts as failing after 7 days or with no previous result
 * (readiness-unknown.ts).
 *
 * The repo's `rule: environment` entries in .shipwright/suppressions.yml count
 * here as they do in the environments scan (environments-decisions.ts).
 *
 * CLI:
 *   agent-readiness-scorer.ts --repo org/repo --root DIR [--commit SHA]
 *     --root is a checkout of the repo; --commit defaults to `git rev-parse HEAD`
 *     in it. Needs SHIPWRIGHT_TASK_STORE_URL / SHIPWRIGHT_TASK_STORE_TOKEN and an
 *     authenticated `gh` CLI. Admin tokens also need an account for the two
 *     POSTs: [--account-id ID] or SHIPWRIGHT_ACCOUNT_ID (agent tokens, which set
 *     SHIPWRIGHT_AGENT_ID, send none). [--task ID] [--scheduled-for ISO] Prints {level, passing, failing,
 *     unknown} JSON, or {outcome: "no_op"}.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAccountId } from "./account-id.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  buildProductionDeps as buildRecorderDeps,
  type RecorderDeps,
  type WorkResult,
  runWithRecorder,
} from "./cron-run-recorder.ts";
import { ENV_CHECK_IDS, ENV_CHECKS } from "./environments-checks.ts";
import {
  decideEnvironmentChecks,
  type EnvDecision,
  EnvironmentEntriesError,
  SUPPRESSIONS_PATH,
} from "./environments-decisions.ts";
import {
  AccessError,
  type BranchInfo,
  type BranchRule,
  type CronRun,
  type CronTask,
  DETECTOR_NOT_AVAILABLE_REASON,
  type DetectorDeps,
  type GitHubClient,
  OWNER_CRON_IDS,
  type PatrolFinding,
  type PatrolFindingStatus,
  runApiDetectors,
  type SystemCron,
  type SystemCronsClient,
  type TaskStoreClient,
  type WorkflowJob,
  type WorkflowRun,
} from "./readiness-api-detectors.ts";
import {
  type CheckResult,
  CRON_DATA_CHECK_IDS,
  CRON_OFF_REASON,
  computeCronLevels,
  computeLevel,
  cronLevelMetric,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  type ReadinessLevel,
} from "./readiness-catalogue.ts";
import {
  type PatternAdoption,
  patternAdoption,
  type ReadinessReader,
  runDetectorsWithReasons,
} from "./readiness-detectors.ts";
import { effectiveResult, isKnown } from "./readiness-unknown.ts";

export const CRON_ID = "agent-readiness";

export interface ScoredCheck {
  id: string;
  level: ReadinessLevel;
  result: CheckResult;
  owner: string;
  /** Short, non-empty explanation of the result. */
  reason: string;
  /** Set on `unknown`: the last known result from the previous snapshot. */
  lastResult?: "pass" | "fail" | "n/a";
  /** Set on `unknown`: ISO time the check first became unknown. */
  unknownSince?: string;
}

/** A check entry as stored in the repo's previous snapshot. */
export interface PreviousCheck {
  id: string;
  result: string;
  lastResult?: string | null;
  unknownSince?: string | null;
}

export interface Score {
  level: 0 | ReadinessLevel;
  passing: number;
  failing: number;
  /** Checks whose source could not be read (before the 7-day carry-forward). */
  unknown: number;
  checks: ScoredCheck[];
  /** Per-cron level (0-5), keyed by system cron id. */
  cronLevels: Record<string, number>;
  /** Use of the shipped pattern defaults; absent when patterns do not load. */
  patternAdoption?: PatternAdoption;
}

/** SC task ids are `SC-{cronId}-{YYYYMMDDTHHMMSSZ}-{owner}-{repo}`. */
export function slotFromTaskId(taskId: string): string | undefined {
  const m = new RegExp(`^SC-${CRON_ID}-(\\d{8}T\\d{6}Z)-`).exec(taskId);
  if (!m) return undefined;
  const t = m[1];
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`;
}

const cronOnFor = (c: SystemCron, repo: string): boolean =>
  c.enabled && (c.repoScope === "all" || c.repos.includes(repo));

/** True when some owning cron is enabled for the repo (this cron does not count). */
export async function isRepoScoped(
  repo: string,
  deps: DetectorDeps,
): Promise<boolean> {
  const crons = await deps.systemCrons.list();
  return crons.some(
    (c) =>
      (OWNER_CRON_IDS as readonly string[]).includes(c.id) &&
      cronOnFor(c, repo),
  );
}

/** Owner crons that are off for the repo. Errors (incl. 401/403) propagate. */
async function cronsOffFor(
  repo: string,
  deps: DetectorDeps,
): Promise<Set<string>> {
  const on = new Set(
    (await deps.systemCrons.list())
      .filter((c) => cronOnFor(c, repo))
      .map((c) => c.id),
  );
  return new Set(OWNER_CRON_IDS.filter((id) => !on.has(id)));
}

// ─── Reader ───────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build"]);

/** Read-only view of a checkout. Never writes. */
export function dirReader(root: string): ReadinessReader {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else if (e.isFile()) files.push(p);
    }
  };
  walk("");
  return {
    listFiles: () => files,
    read: (p) => {
      const abs = join(root, p);
      try {
        return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

// ─── Scoring ──────────────────────────────────────────────────────────────────

type Outcome = { result: CheckResult; reason: string };

const decisionReason = ({ result, reason, error }: EnvDecision): string => {
  if (result === "n/a") return `waived: ${reason}`;
  if (result === "pass") return `met another way: ${reason}`;
  return error ? `${reason}: ${error}` : reason;
};

/**
 * Apply the repo's waivers and `met` entries to the environment checks. An
 * invalid suppressions file does not stop the score: the checks keep their
 * detector's result and a failing one says the file was ignored.
 */
async function applyEnvironmentEntries(
  outcomes: Record<string, Outcome>,
  repo: string,
  reader: ReadinessReader,
  { clock, github }: DetectorDeps,
): Promise<void> {
  try {
    const decisions = await decideEnvironmentChecks({
      repo,
      reader,
      clock,
      github,
    });
    for (const [id, d] of decisions)
      outcomes[ENV_CHECKS[id].readinessId] = {
        result: d.result,
        reason: decisionReason(d),
      };
  } catch (e) {
    if (!(e instanceof EnvironmentEntriesError)) throw e;
    for (const id of ENV_CHECK_IDS) {
      const o = outcomes[ENV_CHECKS[id].readinessId];
      if (o?.result === "fail")
        o.reason += ` (${SUPPRESSIONS_PATH} is invalid, so its entries were ignored)`;
    }
  }
}

/**
 * Run every detector and assemble one result per catalogue check. `previous`
 * is the repo's previous snapshot's checks; an `unknown` check takes its last
 * known result from it. Level and counts use each check's effective result.
 */
export async function scoreRepo(
  repo: string,
  reader: ReadinessReader,
  deps: DetectorDeps,
  previous: readonly PreviousCheck[] = [],
): Promise<Score> {
  const now = deps.clock.now();
  const outcomes: Record<string, Outcome> = {
    ...runDetectorsWithReasons(reader),
  };
  for (const r of await runApiDetectors(repo, deps)) {
    outcomes[r.id] = { result: r.result, reason: r.reason };
  }
  await applyEnvironmentEntries(outcomes, repo, reader, deps);
  const prevById = new Map(previous.map((p) => [p.id, p]));
  const cronsOff = await cronsOffFor(repo, deps);

  const checks: ScoredCheck[] = READINESS_CATALOGUE.map((c) => {
    // Interim rule: a catalogue check whose detector has not shipped is `n/a`
    // (counts as passing), so adding a check never lowers a level.
    let o: Outcome = outcomes[c.id] ?? {
      result: "n/a",
      reason: DETECTOR_NOT_AVAILABLE_REASON,
    };
    // Cron-off rule: data-reading checks are n/a without their cron; the
    // self-maintaining checks fail instead.
    if (cronsOff.has(c.owner)) {
      if (CRON_DATA_CHECK_IDS.has(c.id)) {
        o = { result: "n/a", reason: CRON_OFF_REASON };
      } else if (c.id === `${c.owner}-self-maintaining`) {
        o = { result: "fail", reason: CRON_OFF_REASON };
      }
    }
    const base: ScoredCheck = {
      id: c.id,
      level: c.level,
      result: o.result,
      owner: c.owner,
      reason: o.reason,
    };
    if (o.result !== "unknown") return base;
    const prev = prevById.get(c.id);
    const wasUnknown = prev?.result === "unknown";
    const lastResult = wasUnknown ? prev?.lastResult : prev?.result;
    return {
      ...base,
      ...(isKnown(lastResult) ? { lastResult } : {}),
      unknownSince: (wasUnknown && prev?.unknownSince) || now.toISOString(),
    };
  });
  const effective = checks.map((c) => ({
    id: c.id,
    r: effectiveResult(c, now),
  }));
  const effectiveById = Object.fromEntries(effective.map((e) => [e.id, e.r]));
  const adoption = patternAdoption(reader);
  return {
    ...(adoption ? { patternAdoption: adoption } : {}),
    cronLevels: computeCronLevels(effectiveById),
    level: computeLevel(effectiveById),
    passing: effective.filter((e) => e.r === "pass").length,
    failing: effective.filter((e) => e.r === "fail").length,
    unknown: checks.filter((c) => c.result === "unknown").length,
    checks,
  };
}

/** The repo's previous snapshot's checks; none when absent or unreachable. */
async function fetchPreviousChecks(
  deps: RecorderDeps,
  repo: string,
): Promise<PreviousCheck[]> {
  try {
    const res = await deps.fetchFn(
      `${deps.baseUrl}/readiness-snapshots/latest?repo=${encodeURIComponent(repo)}`,
      { headers: { Authorization: `Bearer ${deps.token}` } },
    );
    if (res.status === 401 || res.status === 403) {
      throw new AccessError("GET /readiness-snapshots/latest", res.status);
    }
    if (!res.ok) return [];
    const body = (await res.json()) as {
      snapshots?: { checks?: PreviousCheck[] }[];
    };
    return body.snapshots?.[0]?.checks ?? [];
  } catch (e) {
    if (e instanceof AccessError) throw e;
    return [];
  }
}

// ─── Run + record ─────────────────────────────────────────────────────────────

export interface RunScorerOptions {
  repo: string;
  commitSha: string;
  reader: ReadinessReader;
  detectorDeps: DetectorDeps;
  recorderDeps: RecorderDeps;
  /** Cron task id / slot, passed through to the run record. */
  taskId?: string;
  scheduledFor?: string;
}

/**
 * Score, POST one snapshot, record one run (`failed` + rethrow on error).
 * A repo no owning cron is enabled for is not scored: the run is `no_op`,
 * no snapshot is posted, and `null` is returned.
 */
export async function runScorer(opts: RunScorerOptions): Promise<Score | null> {
  const { recorderDeps: deps } = opts;
  let score: Score | undefined;
  let skipped = false;
  await runWithRecorder(
    {
      cronId: CRON_ID,
      repo: opts.repo,
      commitSha: opts.commitSha,
      taskId: opts.taskId,
      scheduledFor: opts.scheduledFor,
    },
    async (): Promise<WorkResult> => {
      if (!(await isRepoScoped(opts.repo, opts.detectorDeps))) {
        skipped = true;
        return { outcome: "no_op", metrics: {} };
      }
      score = await scoreRepo(
        opts.repo,
        opts.reader,
        opts.detectorDeps,
        await fetchPreviousChecks(deps, opts.repo),
      );
      const res = await deps.fetchFn(`${deps.baseUrl}/readiness-snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deps.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...(deps.accountId ? { accountId: deps.accountId } : {}),
          repo: opts.repo,
          commitSha: opts.commitSha,
          level: score.level,
          passing: score.passing,
          failing: score.failing,
          checks: score.checks,
          catalogueVersion: String(READINESS_CATALOGUE_VERSION),
          measuredAt: deps.clock.now().toISOString(),
        }),
      });
      if (res.status === 401 || res.status === 403) {
        throw new AccessError("POST /readiness-snapshots", res.status);
      }
      if (!res.ok) {
        throw new Error(`POST /readiness-snapshots failed: HTTP ${res.status}`);
      }
      return {
        outcome: "ok",
        metrics: {
          level: score.level,
          checks_passing: score.passing,
          checks_failing: score.failing,
          checks_unknown: score.unknown,
          ...Object.fromEntries(
            Object.entries(score.patternAdoption ?? {}).map(([state, n]) => [
              `pattern_defaults_${state}`,
              n,
            ]),
          ),
          ...Object.fromEntries(
            Object.entries(score.cronLevels).map(([cron, n]) => [
              cronLevelMetric(cron),
              n,
            ]),
          ),
        },
      };
    },
    deps,
  );
  if (skipped) return null;
  if (!score) throw new Error("scorer produced no score");
  return score;
}

// ─── Production clients ───────────────────────────────────────────────────────

export interface StoreConn {
  fetchFn: typeof fetch;
  baseUrl: string;
  token: string;
  /** Account for the /system-crons read; unset for agent tokens (server-pinned). */
  accountId?: string;
}

/** Task-store reads the API detectors need (cron runs, findings, system crons). */
export function taskStoreClients(conn: StoreConn): {
  taskStore: TaskStoreClient;
  systemCrons: SystemCronsClient;
} {
  const get = (path: string) =>
    conn.fetchFn(`${conn.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
  const q = (cronId: string, repo: string) =>
    `cronId=${encodeURIComponent(cronId)}&repo=${encodeURIComponent(repo)}`;
  const ok = async <T>(res: Response, what: string): Promise<T> => {
    if (res.status === 401 || res.status === 403) {
      throw new AccessError(what, res.status);
    }
    if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    taskStore: {
      async latestRun(cronId, repo) {
        const res = await get(`/cron-runs/latest?${q(cronId, repo)}`);
        if (res.status === 404) return null;
        return ok<CronRun>(res, "GET /cron-runs/latest");
      },
      async newestRun(cronId, repo) {
        const body = await ok<{ runs: CronRun[] }>(
          await get(`/cron-runs?${q(cronId, repo)}&limit=1`),
          "GET /cron-runs",
        );
        return body.runs[0] ?? null;
      },
      async listCronTasks(cronId, repo) {
        // Open tasks only, every page: closed history must not push an old
        // open task off the first page.
        const out: CronTask[] = [];
        let cursor: string | null = null;
        do {
          const page: { tasks?: CronTask[]; nextCursor?: string | null } =
            await ok(
              await get(
                `/tasks?originKind=cron&originRef=${encodeURIComponent(cronId)}&repo=${encodeURIComponent(repo)}&state=open&limit=200${
                  cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
                }`,
              ),
              "GET /tasks",
            );
          out.push(...(page.tasks ?? []));
          cursor = page.nextCursor ?? null;
        } while (cursor);
        return out;
      },
      async listFindings(query: {
        cronId: string;
        repo: string;
        status?: PatrolFindingStatus;
        severity?: string;
        olderThan?: string;
      }) {
        const out: PatrolFinding[] = [];
        let cursor: string | null = null;
        do {
          const page: {
            findings?: PatrolFinding[];
            nextCursor?: string | null;
          } = await ok(
            await get(
              `/patrol-findings?${q(query.cronId, query.repo)}&limit=200${
                query.status ? `&status=${query.status}` : ""
              }${
                query.severity
                  ? `&severity=${encodeURIComponent(query.severity)}`
                  : ""
              }${
                query.olderThan
                  ? `&olderThan=${encodeURIComponent(query.olderThan)}`
                  : ""
              }${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
            ),
            "GET /patrol-findings",
          );
          out.push(...(page.findings ?? []));
          cursor = page.nextCursor ?? null;
        } while (cursor);
        return out;
      },
    },
    systemCrons: {
      async list() {
        const body = await ok<{ systemCrons: SystemCron[] }>(
          await get(
            `/system-crons${conn.accountId ? `?accountId=${encodeURIComponent(conn.accountId)}` : ""}`,
          ),
          "GET /system-crons",
        );
        return body.systemCrons;
      },
    },
  };
}

const JOBS_PER_PAGE = 100;

/** GitHub settings and CI history via the `gh` CLI (read-only `gh api` GETs). */
export function ghSettingsClient(
  apiOverride?: (path: string) => { status: number; body: unknown },
): GitHubClient {
  const api = (path: string): { status: number; body: unknown } => {
    if (apiOverride) return apiOverride(path);
    const r = spawnSync("gh", ["api", "-i", path], {
      encoding: "utf-8",
      env: process.env,
      // A page of pull requests can pass the 1 MiB default.
      maxBuffer: 64 * 1024 * 1024,
    });
    // Over the limit, stdout is cut short but still starts with its status line.
    if (r.error) throw new Error(`gh api ${path} failed: ${r.error.message}`);
    const out = r.stdout ?? "";
    const m = /^HTTP\/[\d.]+ (\d+)/.exec(out);
    const status = m ? Number(m[1]) : r.status === 0 ? 200 : 0;
    if (status === 0) throw new Error(`gh api ${path} failed: ${r.stderr}`);
    const raw = out.slice(out.search(/\r?\n\r?\n/)).trim();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    return { status, body };
  };
  /** The list in a 200 reply, under `key` when the body is an object. */
  const list = <T>(path: string, what: string, key?: string): T[] => {
    const { status, body } = api(path);
    const items = key ? (body as Record<string, unknown> | null)?.[key] : body;
    if (status !== 200 || !Array.isArray(items))
      throw new Error(`GET ${what}: HTTP ${status}`);
    return items as T[];
  };
  return {
    async getDefaultBranch(repo) {
      const { status, body } = api(`repos/${repo}`);
      const b = (body as { default_branch?: string } | null)?.default_branch;
      if (status !== 200 || !b)
        throw new Error(`GET repos/${repo}: HTTP ${status}`);
      return b;
    },
    async getBranch(repo, branch) {
      const { status, body } = api(`repos/${repo}/branches/${branch}`);
      if (status !== 200) throw new Error(`GET branch: HTTP ${status}`);
      return body as BranchInfo;
    },
    async getBranchRules(repo, branch) {
      const { status, body } = api(`repos/${repo}/rules/branches/${branch}`);
      if (status === 404) return [];
      if (status !== 200) throw new Error(`GET branch rules: HTTP ${status}`);
      return (body ?? []) as BranchRule[];
    },
    async listCompletedRuns(repo, workflow, of) {
      const file = encodeURIComponent(workflow.split("/").pop() ?? workflow);
      const filter =
        "branch" in of
          ? `branch=${encodeURIComponent(of.branch)}`
          : `head_sha=${encodeURIComponent(of.headSha)}`;
      return list<WorkflowRun>(
        `repos/${repo}/actions/workflows/${file}/runs?${filter}&status=completed&per_page=30`,
        "workflow runs",
        "workflow_runs",
      );
    },
    async listRunJobs(repo, runId) {
      const jobs: WorkflowJob[] = [];
      for (let page = 1; ; page++) {
        const next = list<WorkflowJob>(
          `repos/${repo}/actions/runs/${runId}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`,
          "workflow run jobs",
          "jobs",
        );
        jobs.push(...next);
        if (next.length < JOBS_PER_PAGE) return jobs;
      }
    },
    async listMergedPulls(repo, base) {
      const pulls = list<{ merged_at: string | null; head: { sha: string } }>(
        `repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=50`,
        "pull requests",
      );
      return pulls
        .flatMap((p) =>
          p.merged_at ? [{ at: Date.parse(p.merged_at), sha: p.head.sha }] : [],
        )
        .sort((a, b) => b.at - a.at)
        .map((p) => p.sha);
    },
  };
}

export function buildDetectorDeps(
  recorder: RecorderDeps,
  clock: Clock,
): DetectorDeps {
  return {
    clock,
    github: ghSettingsClient(),
    ...taskStoreClients({
      fetchFn: recorder.fetchFn,
      baseUrl: recorder.baseUrl,
      token: recorder.token,
      accountId: recorder.accountId,
    }),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  (async () => {
    const args = process.argv.slice(2);
    const flag = (n: string) => {
      const i = args.indexOf(`--${n}`);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const repo = flag("repo");
    const root = flag("root");
    if (!repo || !root) {
      process.stderr.write(
        "usage: agent-readiness-scorer.ts --repo org/repo --root DIR [--commit SHA] [--task ID] [--scheduled-for ISO] [--account-id ID]\n",
      );
      process.exit(2);
    }
    const commitSha =
      flag("commit") ??
      spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf-8",
      }).stdout.trim();
    if (!commitSha)
      throw new Error("could not resolve commit SHA; pass --commit");
    const clock = SystemClock();
    const recorderDeps: RecorderDeps = {
      ...buildRecorderDeps(clock),
      accountId: resolveAccountId({
        flag: flag("account-id"),
        flagName: "--account-id",
      }),
    };
    const taskId = flag("task");
    const score = await runScorer({
      repo,
      commitSha,
      reader: dirReader(root),
      detectorDeps: buildDetectorDeps(recorderDeps, clock),
      recorderDeps,
      taskId,
      scheduledFor:
        flag("scheduled-for") ?? (taskId ? slotFromTaskId(taskId) : undefined),
    });
    console.log(
      JSON.stringify(
        score
          ? {
              level: score.level,
              passing: score.passing,
              failing: score.failing,
              unknown: score.unknown,
            }
          : { outcome: "no_op" },
      ),
    );
  })().catch((e: unknown) => {
    process.stderr.write(`error: ${String(e)}\n`);
    process.exit(2);
  });
}
