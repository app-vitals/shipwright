#!/usr/bin/env bun
// Brings each sibling repo clone up to date in place for a PR review and
// writes the sibling list to state/reviews/pr_{pr}_siblings.txt.
//
// Siblings are the agent's scoped repos minus the PR's own repo, filtered by
// the visibility rules in review-visibility.ts; a disallowed sibling appears
// nowhere in the file or the output. A clone is refreshed with
// `git fetch origin <default> --no-tags` + `git merge --ff-only`, only when it
// is on its default branch with no changes to tracked files and no held git
// lock. Anything else is left untouched and marked `stale`; a clone that
// cannot be read is `unavailable`. Never creates a worktree or copy.
//
// The script always exits 0 and prints one JSON object. Any unexpected error
// yields an empty list plus a warning.
//
// The mode comes from SHIPWRIGHT_REVIEW_SIBLINGS (off | report | report-private
// | enforce; unset or unknown = report). off offers no siblings; report offers
// any sibling to a private PR and only public siblings to a public PR;
// report-private and enforce also offer a private sibling to a public non-fork
// PR (general terms only). Fork PRs never get a private sibling.
//
// File format: first line `# mode: <mode>`, then tab separated, one line per sibling:
//   org/repo  path|-  visibility  commit|-  commitDate|-  status
//
// CLI (JSON arg or stdin):
//   prepare (default):
//     bun run prepare-review-siblings.ts '{"pr":12,"repo":"org/repo"}'
//   moved: report listed commits that moved on disk since the file was written:
//     bun run prepare-review-siblings.ts '{"mode":"moved","pr":12}'
// Optional input: "workspaceRoot" (else $WORKSPACE_ROOT), "perRepoMs", "totalMs".
//
// Standalone: no @app-vitals/agent-lib import, so the plugin stays installable
// from the plugin cache.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  type RepoDir,
  resolveRepoDirs,
  resolveScopedRepos,
  resolveWorkspacePath,
} from "./check-helpers";
import {
  decideSiblingAccess,
  ghLookup,
  parseSiblingMode,
  type RepoLookup,
  type SiblingMode,
  type Visibility,
} from "./review-visibility";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SiblingStatus = "fresh" | "stale" | "unavailable";

export interface SiblingEntry {
  repo: string;
  dir: string | null;
  visibility: Visibility;
  commit: string | null;
  commitDate: string | null;
  status: SiblingStatus;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Runs `git <args>` in `dir`; must stop the work (kill git) when `signal` aborts. */
export type GitRunner = (
  dir: string,
  args: string[],
  signal: AbortSignal,
) => Promise<GitResult>;

export interface Limits {
  perRepoMs: number;
  totalMs: number;
}

export const DEFAULT_LIMITS: Limits = { perRepoMs: 30_000, totalMs: 60_000 };

export interface PrepareDeps {
  scopedRepos: () => Promise<string[]>;
  repoDirs: () => RepoDir[];
  lookup: RepoLookup;
  git: GitRunner;
  fileExists: (path: string) => boolean;
  limits?: Limits;
  /** Rollout mode; unset means `report`. */
  mode?: SiblingMode;
}

export interface PrepareResult {
  siblings: SiblingEntry[];
  warnings: string[];
}

// ─── Pure logic ───────────────────────────────────────────────────────────────

/** Scoped repos minus the PR's own repo (case-insensitive), de-duplicated. */
export function selectSiblings(scoped: string[], prRepo: string): string[] {
  const own = prRepo.toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of scoped) {
    const k = r.toLowerCase();
    if (k === own || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

const dash = (v: string | null) => (v === null || v === "" ? "-" : v);
const undash = (v: string) => (v === "-" ? null : v);

export function formatSiblingLine(e: SiblingEntry): string {
  return [
    e.repo,
    dash(e.dir),
    e.visibility,
    dash(e.commit),
    dash(e.commitDate),
    e.status,
  ].join("\t");
}

export function parseSiblingLine(line: string): SiblingEntry | null {
  const f = line.split("\t");
  if (f.length !== 6) return null;
  const [repo, dir, visibility, commit, commitDate, status] = f;
  if (!repo.includes("/")) return null;
  if (visibility !== "public" && visibility !== "private") return null;
  if (status !== "fresh" && status !== "stale" && status !== "unavailable")
    return null;
  return {
    repo,
    dir: undash(dir),
    visibility,
    commit: undash(commit),
    commitDate: undash(commitDate),
    status,
  };
}

export function parseSiblingFile(content: string): SiblingEntry[] {
  return content
    .split("\n")
    .map(parseSiblingLine)
    .filter((e): e is SiblingEntry => e !== null);
}

const aborted = (r: GitResult) => r.timedOut === true;

async function readCommit(
  dir: string,
  git: GitRunner,
  signal: AbortSignal,
): Promise<{ commit: string; commitDate: string } | null> {
  const r = await git(
    dir,
    ["log", "-1", "--format=%H%x09%cI", "HEAD"],
    signal,
  ).catch(() => undefined);
  if (r === undefined || r.code !== 0) return null;
  const [commit, commitDate] = r.stdout.trim().split("\t");
  return commit ? { commit, commitDate: commitDate ?? "" } : null;
}

async function defaultBranch(
  dir: string,
  git: GitRunner,
  signal: AbortSignal,
): Promise<string | null> {
  const sym = await git(
    dir,
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    signal,
  );
  if (sym.code === 0) {
    const name = sym.stdout.trim().replace(/^origin\//, "");
    if (name) return name;
  }
  for (const cand of ["main", "master"]) {
    const v = await git(
      dir,
      ["rev-parse", "--verify", "-q", `refs/remotes/origin/${cand}`],
      signal,
    );
    if (v.code === 0) return cand;
  }
  return null;
}

async function hasLock(
  dir: string,
  git: GitRunner,
  signal: AbortSignal,
  fileExists: (p: string) => boolean,
): Promise<boolean> {
  for (const name of ["index.lock", "HEAD.lock"]) {
    const r = await git(dir, ["rev-parse", "--git-path", name], signal);
    if (r.code !== 0) continue;
    const p = r.stdout.trim();
    if (p && fileExists(isAbsolute(p) ? p : join(dir, p))) return true;
  }
  return false;
}

/** Refresh one clone in place; never waits on locks and never throws. */
export async function refreshClone(
  dir: string,
  deps: Pick<PrepareDeps, "git" | "fileExists">,
  signal: AbortSignal,
): Promise<{
  commit: string | null;
  commitDate: string | null;
  status: SiblingStatus;
}> {
  const { git, fileExists } = deps;
  const before = await readCommit(dir, git, signal);
  if (!before) return { commit: null, commitDate: null, status: "unavailable" };
  const stale = async () => {
    // A killed merge may have moved HEAD; re-read without the (spent) signal.
    const now =
      (await readCommit(dir, git, new AbortController().signal)) ?? before;
    return { ...now, status: "stale" as const };
  };
  try {
    const branch = await defaultBranch(dir, git, signal);
    if (!branch) return stale();
    const head = await git(
      dir,
      ["symbolic-ref", "--short", "-q", "HEAD"],
      signal,
    );
    if (head.code !== 0 || head.stdout.trim() !== branch) return stale();
    if (await hasLock(dir, git, signal, fileExists)) return stale();
    const st = await git(
      dir,
      ["status", "--porcelain", "--untracked-files=no"],
      signal,
    );
    if (st.code !== 0 || st.stdout.trim() !== "") return stale();
    const fetch = await git(
      dir,
      ["fetch", "origin", branch, "--no-tags"],
      signal,
    );
    if (fetch.code !== 0 || aborted(fetch) || signal.aborted) return stale();
    // The ff merge checks out files in the shared clone; killing it midway
    // leaves index.lock and a partial tree. Never start it once the budget is
    // spent, and once started let it finish (it is local and fast).
    const uninterrupted = new AbortController().signal;
    const merge = await git(
      dir,
      ["merge", "--ff-only", `origin/${branch}`],
      uninterrupted,
    );
    if (merge.code !== 0 || aborted(merge)) return stale();
    const after = (await readCommit(dir, git, uninterrupted)) ?? before;
    return { ...after, status: "fresh" };
  } catch {
    return stale();
  }
}

export async function prepareSiblings(
  input: { pr: number; repo: string },
  deps: PrepareDeps,
): Promise<PrepareResult> {
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const total = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((res) => {
    timer = setTimeout(() => {
      total.abort();
      res("deadline");
    }, limits.totalMs);
  });

  const work = async (): Promise<PrepareResult> => {
    const mode = deps.mode ?? "report";
    if (mode === "off") return { siblings: [], warnings: [] };
    const siblings = selectSiblings(await deps.scopedRepos(), input.repo);
    if (siblings.length === 0) return { siblings: [], warnings: [] };
    const access = await decideSiblingAccess(
      { prRepo: input.repo, prNumber: input.pr, siblings, mode },
      deps.lookup,
    );
    const dirs = deps.repoDirs();
    const allowed = access.filter((a) => a.allowed);
    const entries = await Promise.all(
      allowed.map(async (a): Promise<SiblingEntry> => {
        const dir =
          dirs.find((d) => d.repo.toLowerCase() === a.repo.toLowerCase())
            ?.dir ?? null;
        if (!dir)
          return {
            repo: a.repo,
            dir: null,
            visibility: a.visibility,
            commit: null,
            commitDate: null,
            status: "unavailable",
          };
        const ctl = new AbortController();
        const stop = () => ctl.abort();
        total.signal.addEventListener("abort", stop);
        const t = setTimeout(stop, limits.perRepoMs);
        try {
          const r = await refreshClone(dir, deps, ctl.signal);
          return { repo: a.repo, dir, visibility: a.visibility, ...r };
        } finally {
          clearTimeout(t);
          total.signal.removeEventListener("abort", stop);
        }
      }),
    );
    return { siblings: entries, warnings: [] };
  };

  try {
    const r = await Promise.race([work(), deadline]);
    if (r === "deadline")
      return {
        siblings: [],
        warnings: [`sibling preparation exceeded ${limits.totalMs} ms`],
      };
    return r;
  } catch (e) {
    return {
      siblings: [],
      warnings: [`sibling preparation failed: ${(e as Error).message}`],
    };
  } finally {
    clearTimeout(timer);
    total.abort();
  }
}

// ─── Moved-commit mode ────────────────────────────────────────────────────────

export interface MovedSibling {
  repo: string;
  listed: string;
  /** Commit on disk now; null when the clone can no longer be read. */
  now: string | null;
}

/** Compare each listed commit with the commit on disk now. */
export async function findMoved(
  entries: SiblingEntry[],
  git: GitRunner,
  limitMs = 10_000,
): Promise<MovedSibling[]> {
  const moved = await Promise.all(
    entries.map(async (e): Promise<MovedSibling | null> => {
      if (!e.dir || !e.commit) return null;
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), limitMs);
      try {
        const cur = await readCommit(e.dir, git, ctl.signal);
        if (cur?.commit === e.commit) return null;
        return { repo: e.repo, listed: e.commit, now: cur?.commit ?? null };
      } finally {
        clearTimeout(t);
      }
    }),
  );
  return moved.filter((m): m is MovedSibling => m !== null);
}

// ─── CLI plumbing ─────────────────────────────────────────────────────────────

export type CliInput = {
  mode: "prepare" | "moved";
  pr: number;
  repo?: string;
  workspaceRoot?: string;
  perRepoMs?: number;
  totalMs?: number;
};

export function parseCliInput(raw: string): CliInput {
  const p = JSON.parse(raw);
  const mode = p?.mode ?? "prepare";
  if (mode !== "prepare" && mode !== "moved")
    throw new Error('"mode" must be "prepare" or "moved"');
  if (!Number.isInteger(p?.pr)) throw new Error('Input needs integer "pr"');
  if (mode === "prepare" && typeof p.repo !== "string")
    throw new Error('prepare mode needs string "repo"');
  return { ...p, mode };
}

export interface FileIO {
  mkdirp: (dir: string) => void;
  writeFile: (path: string, content: string) => void;
  readFile: (path: string) => string | null;
}

/** First line of the siblings file; parseSiblingLine skips it (not 6 fields). */
export const MODE_LINE_PREFIX = "# mode: ";

export function siblingsFilePath(root: string, pr: number): string {
  return `${root}/state/reviews/pr_${pr}_siblings.txt`;
}

export interface RunDeps {
  prepare: PrepareDeps;
  io: FileIO;
  env: Record<string, string | undefined>;
}

/** Runs one CLI invocation; never throws. */
export async function run(
  raw: string,
  deps: RunDeps,
): Promise<Record<string, unknown>> {
  let input: CliInput | undefined;
  try {
    input = parseCliInput(raw);
    const root = input.workspaceRoot || deps.env.WORKSPACE_ROOT;
    if (!root) throw new Error("WORKSPACE_ROOT is not set");
    const file = siblingsFilePath(root, input.pr);
    if (input.mode === "moved") {
      const content = deps.io.readFile(file);
      if (content === null)
        return { moved: [], warnings: ["no sibling file to compare"] };
      const moved = await findMoved(
        parseSiblingFile(content),
        deps.prepare.git,
      );
      return { moved, warnings: [] };
    }
    const limits = {
      perRepoMs: input.perRepoMs ?? DEFAULT_LIMITS.perRepoMs,
      totalMs: input.totalMs ?? DEFAULT_LIMITS.totalMs,
    };
    const mode = parseSiblingMode(deps.env.SHIPWRIGHT_REVIEW_SIBLINGS);
    const result = await prepareSiblings(
      { pr: input.pr, repo: input.repo as string },
      { ...deps.prepare, limits, mode },
    );
    const body = [
      `${MODE_LINE_PREFIX}${mode}`,
      ...result.siblings.map(formatSiblingLine),
    ].join("\n");
    deps.io.mkdirp(`${root}/state/reviews`);
    deps.io.writeFile(file, `${body}\n`);
    return {
      mode,
      siblings: result.siblings,
      file,
      warnings: result.warnings,
    };
  } catch (e) {
    const warnings = [
      `prepare-review-siblings failed: ${(e as Error).message}`,
    ];
    return input?.mode === "moved"
      ? { moved: [], warnings }
      : { siblings: [], file: null, warnings };
  }
}

// ─── Real IO ──────────────────────────────────────────────────────────────────

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "true",
  SSH_ASKPASS: "true",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
};

/** Real git; kills the whole git process group when the signal aborts. */
export const realGit: GitRunner = (dir, args, signal) =>
  new Promise((resolve) => {
    if (signal.aborted)
      return resolve({ code: 124, stdout: "", stderr: "", timedOut: true });
    let out = "";
    let err = "";
    let timedOut = false;
    let settled = false;
    const child = spawn("git", ["-C", dir, ...args], {
      env: { ...process.env, ...GIT_ENV },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout: out, stderr: err, timedOut });
    };
    const onAbort = () => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // Do not wait for pipes held open by grandchildren.
      done(124);
    };
    signal.addEventListener("abort", onAbort);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => {
      err += String(e);
      done(127);
    });
    child.on("close", (code) => done(code ?? 1));
  });

if (import.meta.main) {
  const fs = await import("node:fs");
  const arg = process.argv[2];
  let output: Record<string, unknown>;
  try {
    const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
    const workspace = resolveWorkspacePath();
    output = await run(raw, {
      env: process.env,
      io: {
        mkdirp: (d) => fs.mkdirSync(d, { recursive: true }),
        writeFile: (p, c) => fs.writeFileSync(p, c),
        readFile: (p) => {
          try {
            return fs.readFileSync(p, "utf8");
          } catch {
            return null;
          }
        },
      },
      prepare: {
        scopedRepos: () => resolveScopedRepos(workspace),
        repoDirs: () => resolveRepoDirs(workspace),
        lookup: ghLookup,
        git: realGit,
        fileExists: existsSync,
      },
    });
  } catch (e) {
    output = {
      siblings: [],
      file: null,
      warnings: [`prepare-review-siblings failed: ${(e as Error).message}`],
    };
  }
  console.log(JSON.stringify(output));
  process.exit(0);
}
