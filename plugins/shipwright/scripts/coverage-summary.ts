#!/usr/bin/env bun
// Coverage-summary reader (CVT-1.2).
//
// Finds coverage artifacts published by CI on a repo's default branch, parses
// them with the standalone coverage/ modules, prints one result per commit and
// optionally records each result in the task store.
//
// CLI:
//   bun run coverage-summary.ts --repo owner/repo [--record] [--max-backfill 50]
//                               [--account-id ID]
//
// Env: SHIPWRIGHT_TASK_STORE_URL / SHIPWRIGHT_TASK_STORE_TOKEN for --record.
// With an admin token, --record also needs an account: --account-id or
// SHIPWRIGHT_ACCOUNT_ID, sent as `accountId` in the POST body; without one
// the commit's outcome is `record_failed`. Agent tokens (SHIPWRIGHT_AGENT_ID
// set) send no accountId.
//
// measuredAt is the artifact's `created_at` (when the coverage was uploaded).
//
// Pure logic with an injected command runner and HTTP client; the CLI lives
// under `import.meta.main`. No dependency on any workspace package.

import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CoverageExclusionError,
  EXCLUSION_FILE_PATH,
  type ExclusionConfig,
  findDeadEntries,
  isExcludedPath,
  parseExclusionConfig,
} from "./coverage/exclusions.ts";
import { resolveAccountId } from "./account-id.ts";
import { detectFormat } from "./coverage/detect.ts";
import { normalizeReports, type ReportFile } from "./coverage/normalize.ts";
import type { NormalizedCoverage } from "./coverage/types.ts";

export const ARTIFACT_NAME = "shipwright-coverage";
export const DEFAULT_MAX_BACKFILL = 50;
/** A drop in measured file count of more than this percent in one step warns. */
export const DROP_THRESHOLD_FILES_PCT = 10;
/** A drop in total measured lines of more than this percent in one step warns. */
export const DROP_THRESHOLD_LINES_PCT = 10;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}
export type CommandRunner = (cmd: string[]) => CommandResult;

export interface HttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}
export interface HttpResponse {
  status: number;
  body: unknown;
}
export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

export interface ReaderDeps {
  run: CommandRunner;
  http: HttpClient;
  env: Record<string, string | undefined>;
  /** Creates an empty temp directory for a download. */
  makeTempDir: () => string;
  removeDir: (dir: string) => void;
  readReports: (dir: string) => ReportFile[];
}

export interface Artifact {
  id: number;
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run?: { id: number; head_branch: string; head_sha: string };
}

export type RecordOutcome =
  | { status: "recorded" }
  | { status: "record_skipped" }
  | { status: "record_failed"; error: string };

export interface ExcludedSummary {
  /** Lines (lcov LF) belonging to excluded files. */
  lines: number;
  /** Excluded lines as a percent of all lines, before exclusion. */
  pct: number;
}

export type CommitResult = NormalizedCoverage & {
  excluded: ExcludedSummary;
  /** Exclusion entries that matched no file in the report; omitted if none. */
  deadEntries?: string[];
  /** Distinct source files measured (lcov only); omitted when unknown. */
  measuredFiles?: number;
  /** Set when the measured set fell sharply vs the previous default-branch artifact. */
  dropWarning?: string;
  commitSha: string;
  branch: string;
  runUrl: string;
  measuredAt: string;
  record?: RecordOutcome;
};

/** What a drop check compares between consecutive artifacts. */
export interface MeasuredSet {
  files?: number;
  lines: number;
}

export type NotReportingReason =
  | "no_artifact"
  | "all_expired"
  | "no_default_branch_artifact"
  | "no_new_artifact"
  | "download_failed"
  | "unparseable";

export interface NotReporting {
  status: "not_reporting";
  reason: NotReportingReason;
}

// ─── Pure selection ───────────────────────────────────────────────────────────

/** Keeps unexpired artifacts from the default branch; or explains why none. */
export function filterArtifacts(
  artifacts: Artifact[],
  defaultBranch: string,
): { artifacts: Artifact[] } | NotReporting {
  const named = artifacts.filter((a) => a.name === ARTIFACT_NAME);
  if (named.length === 0)
    return { status: "not_reporting", reason: "no_artifact" };
  const live = named.filter((a) => !a.expired);
  if (live.length === 0)
    return { status: "not_reporting", reason: "all_expired" };
  const onDefault = live.filter(
    (a) =>
      a.workflow_run?.head_branch === defaultBranch && a.workflow_run.head_sha,
  );
  if (onDefault.length === 0) {
    return { status: "not_reporting", reason: "no_default_branch_artifact" };
  }
  return { artifacts: onDefault };
}

/** One artifact per commit SHA; the newest wins. */
export function dedupeByCommit(artifacts: Artifact[]): Artifact[] {
  const byCommit = new Map<string, Artifact>();
  for (const a of artifacts) {
    const sha = a.workflow_run?.head_sha ?? "";
    const cur = byCommit.get(sha);
    if (!cur || Date.parse(a.created_at) > Date.parse(cur.created_at)) {
      byCommit.set(sha, a);
    }
  }
  return [...byCommit.values()];
}

/**
 * Artifacts newer than the latest stored snapshot, oldest first. With no
 * snapshot, or more than maxBackfill candidates, only the newest maxBackfill
 * (still oldest first) are kept.
 */
export function selectArtifacts(
  artifacts: Artifact[],
  latestMeasuredAt: string | null,
  maxBackfill: number,
): Artifact[] {
  const cutoff = latestMeasuredAt ? Date.parse(latestMeasuredAt) : null;
  const newer = dedupeByCommit(artifacts)
    .filter((a) => cutoff === null || Date.parse(a.created_at) > cutoff)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return maxBackfill > 0 && newer.length > maxBackfill
    ? newer.slice(newer.length - maxBackfill)
    : newer;
}

/** Tolerates `{snapshots:[...]}` or a bare array; null on anything else. */
export function extractLatestMeasuredAt(body: unknown): string | null {
  const list = Array.isArray(body)
    ? body
    : (body as { snapshots?: unknown } | null)?.snapshots;
  if (!Array.isArray(list) || list.length === 0) return null;
  const at = (list[0] as { measuredAt?: unknown } | null)?.measuredAt;
  return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : null;
}

// ─── Drop guard ───────────────────────────────────────────────────────────────

function dropPct(prev: number, curr: number): number | null {
  return prev > 0 ? ((prev - curr) / prev) * 100 : null;
}

/**
 * Warning text when files or total lines fell by more than the thresholds
 * since the previous artifact; null with no prior, a stable set, or growth.
 * A signal only — it never changes the gate verdict.
 */
export function detectCoverageDrop(
  prev: MeasuredSet | null | undefined,
  curr: MeasuredSet,
): string | null {
  if (!prev) return null;
  const parts: string[] = [];
  if (prev.files !== undefined && curr.files !== undefined) {
    const d = dropPct(prev.files, curr.files);
    if (d !== null && d > DROP_THRESHOLD_FILES_PCT) {
      parts.push(`files ${prev.files} -> ${curr.files} (-${d.toFixed(1)}%)`);
    }
  }
  const dl = dropPct(prev.lines, curr.lines);
  if (dl !== null && dl > DROP_THRESHOLD_LINES_PCT) {
    parts.push(`lines ${prev.lines} -> ${curr.lines} (-${dl.toFixed(1)}%)`);
  }
  return parts.length === 0
    ? null
    : `coverage measured set dropped sharply: ${parts.join(", ")}`;
}

/** Distinct, non-excluded SF paths across lcov reports; undefined if none are lcov. */
export function countLcovFiles(
  reports: ReportFile[],
  exclude?: (path: string) => boolean,
): number | undefined {
  const lcov = reports.filter(
    (r) => detectFormat(r.name, r.content) === "lcov",
  );
  if (lcov.length === 0) return undefined;
  const paths = new Set<string>();
  for (const r of lcov) {
    for (const raw of r.content.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("SF:")) continue;
      const path = line.slice(3);
      if (!exclude?.(path)) paths.add(path);
    }
  }
  return paths.size;
}

// ─── I/O helpers ──────────────────────────────────────────────────────────────

function ghJson(run: CommandRunner, args: string[]): unknown {
  const res = run(["gh", ...args]);
  if (!res.ok)
    throw new Error(`gh ${args.join(" ")} failed: ${res.stderr.trim()}`);
  return JSON.parse(res.stdout);
}

/**
 * Fetches the repo exclusion file at the given commit. A 404 means the
 * repo has no exclusions (null); any other failure throws.
 */
export function fetchExclusionConfig(
  run: CommandRunner,
  repo: string,
  sha: string,
): ExclusionConfig | null {
  const res = run([
    "gh",
    "api",
    `repos/${repo}/contents/${EXCLUSION_FILE_PATH}?ref=${sha}`,
  ]);
  if (!res.ok) {
    if (/404|not found/i.test(res.stderr)) return null;
    throw new CoverageExclusionError(
      `could not fetch ${EXCLUSION_FILE_PATH} at ${sha}: ${res.stderr.trim()}`,
    );
  }
  let content: unknown;
  try {
    content = (JSON.parse(res.stdout) as { content?: unknown }).content;
  } catch {
    content = undefined;
  }
  if (typeof content !== "string") {
    throw new CoverageExclusionError(
      `${EXCLUSION_FILE_PATH} at ${sha}: unexpected contents API response`,
    );
  }
  return parseExclusionConfig(
    Buffer.from(content.replace(/\s/g, ""), "base64").toString("utf8"),
  );
}

function storeConfig(env: ReaderDeps["env"]) {
  const url = env.SHIPWRIGHT_TASK_STORE_URL;
  const token = env.SHIPWRIGHT_TASK_STORE_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

async function fetchLatestMeasuredAt(
  deps: ReaderDeps,
  repo: string,
): Promise<string | null> {
  const cfg = storeConfig(deps.env);
  if (!cfg) return null;
  try {
    const res = await deps.http({
      method: "GET",
      url: `${cfg.url}/coverage-snapshots?repo=${encodeURIComponent(repo)}&limit=1`,
      headers: { Authorization: `Bearer ${cfg.token}` },
    });
    return res.status >= 200 && res.status < 300
      ? extractLatestMeasuredAt(res.body)
      : null;
  } catch {
    return null;
  }
}

async function recordResult(
  deps: ReaderDeps,
  repo: string,
  r: CommitResult,
  accountFlag?: string,
): Promise<RecordOutcome> {
  const cfg = storeConfig(deps.env);
  if (!cfg) return { status: "record_skipped" };
  let accountId: string | undefined;
  try {
    accountId = resolveAccountId({
      flag: accountFlag,
      flagName: "--account-id",
      env: deps.env,
    });
  } catch (e) {
    return {
      status: "record_failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
  const body: Record<string, unknown> = {
    ...(accountId ? { accountId } : {}),
    repo,
    branch: r.branch,
    commitSha: r.commitSha,
    linesCovered: r.lines.covered,
    linesTotal: r.lines.total,
    tool: r.tool,
    runUrl: r.runUrl,
    measuredAt: r.measuredAt,
  };
  if (r.branches) {
    body.branchesCovered = r.branches.covered;
    body.branchesTotal = r.branches.total;
  }
  if (r.functions) {
    body.functionsCovered = r.functions.covered;
    body.functionsTotal = r.functions.total;
  }
  try {
    const res = await deps.http({
      method: "POST",
      url: `${cfg.url}/coverage-snapshots`,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return res.status >= 200 && res.status < 300
      ? { status: "recorded" }
      : { status: "record_failed", error: `HTTP ${res.status}` };
  } catch (e) {
    return {
      status: "record_failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ─── Orchestration ────────────────────────────────────────────────────────────

export interface Options {
  repo: string;
  record: boolean;
  maxBackfill: number;
  /** `--account-id`; admin-token recording falls back to SHIPWRIGHT_ACCOUNT_ID. */
  accountId?: string;
}

export async function readCoverageSummary(
  opts: Options,
  deps: ReaderDeps,
): Promise<CommitResult[] | NotReporting> {
  const { repo } = opts;
  const repoInfo = ghJson(deps.run, ["api", `repos/${repo}`]) as {
    default_branch?: string;
  };
  if (!repoInfo.default_branch)
    throw new Error("could not resolve default branch");
  const defaultBranch = repoInfo.default_branch;

  const listing = ghJson(deps.run, [
    "api",
    `repos/${repo}/actions/artifacts?name=${ARTIFACT_NAME}&per_page=100`,
  ]) as { artifacts?: Artifact[] };
  const filtered = filterArtifacts(listing.artifacts ?? [], defaultBranch);
  if ("status" in filtered) return filtered;

  const latest = await fetchLatestMeasuredAt(deps, repo);
  const selected = selectArtifacts(
    filtered.artifacts,
    latest,
    opts.maxBackfill,
  );
  if (selected.length === 0) {
    return { status: "not_reporting", reason: "no_new_artifact" };
  }

  // Baseline: the newest default-branch artifact older than the first selected
  // one. It is read only to anchor the drop check, never returned or recorded.
  const oldestSelected = Date.parse(selected[0]?.created_at ?? "");
  const baselineArtifact = dedupeByCommit(filtered.artifacts)
    .filter((a) => Date.parse(a.created_at) < oldestSelected)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];

  let downloadFailures = 0;
  const readOne = (artifact: Artifact): CommitResult | null => {
    const runId = artifact.workflow_run?.id;
    const dir = deps.makeTempDir();
    try {
      const runInfo = ghJson(deps.run, [
        "api",
        `repos/${repo}/actions/runs/${runId}`,
      ]) as { html_url?: string };
      const dl = deps.run([
        "gh",
        "run",
        "download",
        String(runId),
        "--repo",
        repo,
        "--name",
        ARTIFACT_NAME,
        "--dir",
        dir,
      ]);
      if (!dl.ok || !runInfo.html_url) {
        downloadFailures++;
        return null;
      }
      const sha = artifact.workflow_run?.head_sha ?? "";
      const exclusions = fetchExclusionConfig(deps.run, repo, sha);
      const exclude = exclusions
        ? (p: string) => isExcludedPath(exclusions, p)
        : undefined;
      const reports = deps.readReports(dir);
      const normalized = normalizeReports(reports, exclude);
      if (!normalized) return null;
      const { excludedLines = 0, paths = [], ...counts } = normalized;
      const allLines = counts.lines.total + excludedLines;
      const excluded: ExcludedSummary = {
        lines: excludedLines,
        pct: allLines === 0 ? 0 : (excludedLines / allLines) * 100,
      };
      let deadEntries: string[] = [];
      if (exclusions) {
        if (excluded.pct > exclusions.maxExcludedPct) {
          throw new CoverageExclusionError(
            `${EXCLUSION_FILE_PATH} at ${sha}: excluded ${excluded.pct.toFixed(2)}% of lines, above maxExcludedPct ${exclusions.maxExcludedPct}`,
          );
        }
        deadEntries = findDeadEntries(exclusions, paths);
      }
      const measuredFiles = countLcovFiles(reports, exclude);
      return {
        ...counts,
        excluded,
        ...(deadEntries.length > 0 ? { deadEntries } : {}),
        ...(measuredFiles !== undefined ? { measuredFiles } : {}),
        commitSha: sha,
        branch: defaultBranch,
        runUrl: runInfo.html_url,
        measuredAt: artifact.created_at,
      };
    } catch (e) {
      if (e instanceof CoverageExclusionError) throw e;
      downloadFailures++;
      return null;
    } finally {
      deps.removeDir(dir);
    }
  };

  const measuredOf = (r: CommitResult): MeasuredSet => ({
    files: r.measuredFiles,
    lines: r.lines.total,
  });

  let prevSet: MeasuredSet | null = null;
  if (baselineArtifact) {
    const baseline = readOne(baselineArtifact);
    prevSet = baseline ? measuredOf(baseline) : null;
    // A failed baseline read must not count against the selected artifacts.
    if (!baseline) downloadFailures = 0;
  }

  const results: CommitResult[] = [];
  for (const artifact of selected) {
    const r = readOne(artifact);
    if (!r) continue;
    const warning = detectCoverageDrop(prevSet, measuredOf(r));
    if (warning) r.dropWarning = warning;
    prevSet = measuredOf(r);
    results.push(r);
  }

  if (results.length === 0) {
    return {
      status: "not_reporting",
      reason:
        downloadFailures === selected.length
          ? "download_failed"
          : "unparseable",
    };
  }

  if (opts.record) {
    for (const r of results) r.record = await recordResult(deps, repo, r, opts.accountId);
  }
  return results;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

export function parseArgs(argv: string[]): Options {
  let repo = "";
  let record = false;
  let maxBackfill = DEFAULT_MAX_BACKFILL;
  let accountId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") repo = argv[++i] ?? "";
    else if (arg === "--record") record = true;
    else if (arg === "--account-id") accountId = argv[++i] ?? "";
    else if (arg === "--max-backfill") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error("--max-backfill must be a positive integer");
      }
      maxBackfill = n;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error("--repo {owner}/{repo} is required");
  }
  return { repo, record, maxBackfill, accountId };
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? listFiles(p) : [p];
  });
}

export const realDeps = (): ReaderDeps => ({
  run: (cmd) => {
    const r = spawnSync(cmd[0] as string, cmd.slice(1), { encoding: "utf8" });
    return {
      ok: r.status === 0,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  },
  http: async (req) => {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  },
  env: process.env,
  makeTempDir: () => mkdtempSync(join(tmpdir(), "cov-")),
  removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
  readReports: (dir) =>
    listFiles(dir).map((p) => ({
      name: p.slice(dir.length + 1),
      content: readFileSync(p, "utf8"),
    })),
});

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const out = await readCoverageSummary(opts, realDeps());
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
