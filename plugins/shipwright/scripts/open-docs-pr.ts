/**
 * plugins/shipwright/scripts/open-docs-pr.ts
 *
 * The one docs-PR step shared by /prd and /plan-session. It
 *   1. stages the session's planning files on the docs branch in a worktree
 *      (plain `git add` of the specific files), resolved in this order:
 *        a. `--worktree <path>` when it is a git worktree on the expected branch;
 *        b. else the worktree that already holds the expected branch
 *           (`git worktree list --porcelain`), with a one-line note;
 *        c. else a new worktree at
 *           ${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}
 *           (resumed from origin/{branch} when it exists, else from the default
 *           ref). Only then are planning files copied from this checkout.
 *      The expected branch is docs/plan-{session} (or the -{n} branch the
 *      merged-PR rule resolves), or `--branch`. No worktree is ever removed.
 *   2. runs the mechanical secret-pattern scrub over the staged diff,
 *   3. reuses the open `docs/plan-{session}` PR, or opens `docs/plan-{session}`
 *      / the next free `docs/plan-{session}-{n}` (n starts at 2) with the
 *      `shipwright` label,
 *   4. PATCHes `prUrl` on every document passed with `--doc kind:number:id`
 *      (also when it reused an already-open PR),
 *   5. prints the PR URL (empty line when none).
 *
 * Self-contained (no @app-vitals/* imports): the plugin installs standalone.
 * Process, filesystem and HTTP access are injected. It never fails the command:
 * every problem becomes a warning and the process exits 0.
 *
 * Usage:
 *   bun open-docs-pr.ts --session S --title "docs(planning): add S plan" \
 *     [--body "..."] [--file SPEC-0002.md]... --doc plan:1:ID [--doc spec:2:ID]... \
 *     [--worktree PATH] [--branch NAME]
 * `--file` names files inside planning/{S}/; with none, PLAN.md, PRODUCT-SPEC.md,
 * ROADMAP.md and every SPEC-*.md that exists are used.
 * Env: SHIPWRIGHT_TASK_STORE_URL, SHIPWRIGHT_TASK_STORE_TOKEN,
 * SHIPWRIGHT_WORKTREE_DIR (default $HOME/worktrees).
 * Notes (which worktree was used) go to stderr and are not failures.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<ExecResult>;

export interface FsLike {
  exists(path: string): boolean;
  mkdirp(path: string): void;
  copy(from: string, to: string): void;
  readDir(path: string): string[];
}

export type HttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number }>;

export interface Deps {
  exec: Exec;
  fs: FsLike;
  fetch: HttpFetch;
  storeUrl: string | undefined;
  storeToken: string | undefined;
  /** Environment access (SHIPWRIGHT_WORKTREE_DIR, HOME); defaults to empty. */
  env?: Record<string, string | undefined>;
}

export interface DocRef {
  kind: string;
  number: number;
  id: string;
}

export interface Options {
  session: string;
  /** File names inside planning/{session}/; empty = the standard set. */
  files: string[];
  title: string;
  body: string;
  docs: DocRef[];
  /** Caller's worktree, expected to be on the docs branch. */
  worktree?: string;
  /** Explicit docs branch; default docs/plan-{session}. */
  branch?: string;
}

export interface Result {
  url: string | null;
  branch: string | null;
  /** Document ids whose prUrl was PATCHed successfully. */
  patched: string[];
  warnings: string[];
  /** One-line informational notes (not failures). */
  notes: string[];
}

/** Private key headers and well-known cloud/vendor token prefixes. */
export const SECRET_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|xox[baprs]-[A-Za-z0-9-]+|AIza[0-9A-Za-z_-]{35}/;

const MAX_BRANCH_SUFFIX = 50;

// ─── Pure helpers ─────────────────────────────────────────────────────────────

export function parseDocRef(raw: string): DocRef | null {
  const m = /^([a-z]+):(\d+):(.+)$/.exec(raw);
  if (!m) return null;
  return { kind: m[1] as string, number: Number(m[2]), id: m[3] as string };
}

export function parseArgs(argv: string[]): {
  options: Options | null;
  errors: string[];
} {
  const errors: string[] = [];
  const files: string[] = [];
  const docs: DocRef[] = [];
  let session = "";
  let title = "";
  let body = "";
  let worktree = "";
  let branch = "";
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const val = argv[i + 1] ?? "";
    switch (flag) {
      case "--session":
        session = val;
        i++;
        break;
      case "--title":
        title = val;
        i++;
        break;
      case "--body":
        body = val;
        i++;
        break;
      case "--worktree":
        worktree = val;
        i++;
        break;
      case "--branch":
        branch = val;
        i++;
        break;
      case "--file":
        if (val) files.push(val);
        i++;
        break;
      case "--doc": {
        const d = parseDocRef(val);
        if (d) docs.push(d);
        else errors.push(`bad --doc '${val}' (want kind:number:id)`);
        i++;
        break;
      }
      default:
        errors.push(`unknown argument '${flag}'`);
    }
  }
  if (!session) errors.push("--session is required");
  if (!title) errors.push("--title is required");
  if (!session || !title) return { options: null, errors };
  return {
    options: {
      session,
      files,
      title,
      body: body || `Planning documents for session \`${session}\`.`,
      docs,
      ...(worktree ? { worktree } : {}),
      ...(branch ? { branch } : {}),
    },
    errors,
  };
}

/** The first existing `OPEN` PR for a head branch, from `gh pr list --json`. */
function parsePrList(stdout: string): { state: string; url: string } | null {
  try {
    const rows = JSON.parse(stdout) as { state?: string; url?: string }[];
    const first = rows[0];
    if (!first?.url || !first.state) return null;
    return { state: first.state, url: first.url };
  } catch {
    return null;
  }
}

export interface WorktreeEntry {
  path: string;
  branch: string | null;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(stdout: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  for (const block of stdout.split(/\n\s*\n/)) {
    let path = "";
    let branch: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9).trim();
      else if (line.startsWith("branch "))
        branch = line
          .slice(7)
          .trim()
          .replace(/^refs\/heads\//, "");
    }
    if (path) out.push({ path, branch });
  }
  return out;
}

/** Last segment of the origin URL, without .git, lowercased. */
export function repoSlug(url: string): string {
  const seg = url.trim().replace(/\/+$/, "").split(/[/:]/).pop();
  return (seg ?? "").replace(/\.git$/, "").toLowerCase();
}

// ─── Core ─────────────────────────────────────────────────────────────────────

export async function openDocsPr(opts: Options, deps: Deps): Promise<Result> {
  const result: Result = {
    url: null,
    branch: null,
    patched: [],
    warnings: [],
    notes: [],
  };
  const warn = (m: string) => result.warnings.push(m);

  try {
    result.url = await stageAndOpen(opts, deps, result, warn);
  } catch (e) {
    result.url = null;
    warn(`Docs PR not opened — ${String(e)}`);
  }

  if (result.url) {
    await recordPrUrl(result.url, opts.docs, deps, result, warn);
  }
  return result;
}

async function stageAndOpen(
  opts: Options,
  deps: Deps,
  result: Result,
  warn: (m: string) => void,
): Promise<string | null> {
  const { exec, fs } = deps;
  // A valid --worktree names the repo, so the process cwd need not be a
  // git checkout; otherwise (or when it is not a repo) discover from the cwd.
  const given = opts.worktree ? resolve(opts.worktree) : "";
  const givenTop = given
    ? await exec("git", ["-C", given, "rev-parse", "--show-toplevel"])
    : null;
  const givenTopPath =
    givenTop?.code === 0 && givenTop.stdout.trim() ? givenTop.stdout.trim() : "";
  const root = givenTopPath
    ? givenTop
    : await exec("git", ["rev-parse", "--show-toplevel"]);
  const repoRoot = root?.stdout.trim() ?? "";
  if (!root || root.code !== 0 || !repoRoot) {
    warn("Docs PR skipped — not a git checkout.");
    return null;
  }
  if ((await exec("gh", ["--version"])).code !== 0) {
    warn("Docs PR skipped — gh unavailable.");
    return null;
  }

  await exec("git", ["-C", repoRoot, "fetch", "-q", "origin"]);
  const head = await exec("git", [
    "-C",
    repoRoot,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  const defaultRef =
    head.code === 0 && head.stdout.trim() ? head.stdout.trim() : "origin/main";
  const baseBranch = defaultRef.replace(/^origin\//, "");

  // Reuse an OPEN docs PR; if the previous one merged or closed, move on to
  // docs/plan-{session}-2, -3, ... until one is open or unused.
  const prList = async (head: string) => {
    // gh resolves the repo from its cwd; pin it to repoRoot so a non-git
    // (or other-repo) process cwd does not misread as "no PR".
    const list = await exec(
      "gh",
      ["pr", "list", "--head", head, "--state", "all", "--json", "url,state"],
      { cwd: repoRoot },
    );
    return list.code === 0 ? parsePrList(list.stdout) : null;
  };
  const prefix = `docs/plan-${opts.session}`;
  let branch = opts.branch || prefix;
  let reuseUrl: string | null = null;
  if (opts.branch) {
    const found = await prList(branch);
    if (found?.state === "OPEN") reuseUrl = found.url;
  } else {
    for (let n = 1; n < MAX_BRANCH_SUFFIX; n++) {
      const found = await prList(branch);
      if (!found) break;
      if (found.state === "OPEN") {
        reuseUrl = found.url;
        break;
      }
      branch = `${prefix}-${n + 1}`;
    }
  }
  result.branch = branch;

  // ── Resolve the worktree: --worktree, else the one holding the branch,
  // else create one at the convention path. Nothing is ever removed.
  const list = await exec("git", [
    "-C",
    repoRoot,
    "worktree",
    "list",
    "--porcelain",
  ]);
  const entries = list.code === 0 ? parseWorktreeList(list.stdout) : [];
  const holder = entries.find((e) => e.branch === branch);

  // Convention path: ${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{slug}-docs-plan-{session}
  const conventionPath = async (): Promise<string> => {
    const home = deps.env?.HOME;
    const dirBase =
      deps.env?.SHIPWRIGHT_WORKTREE_DIR ||
      (home ? join(home, "worktrees") : "");
    if (!dirBase) return "";
    const remote = await exec("git", [
      "-C",
      repoRoot,
      "remote",
      "get-url",
      "origin",
    ]);
    const slug =
      (remote.code === 0 ? repoSlug(remote.stdout) : "") ||
      (repoRoot.split("/").pop() ?? "repo").toLowerCase();
    return join(dirBase, `${slug}-${branch.replace(/\//g, "-")}`);
  };

  let wt = "";
  let created = false;
  let givenDetail = "";
  if (opts.worktree) {
    const topPath = givenTopPath || given;
    const entry = entries.find((e) => e.path === topPath || e.path === given);
    if (entry?.branch === branch) {
      wt = entry.path;
    } else if (entry) {
      givenDetail = `--worktree ${opts.worktree} is on ${entry.branch ?? "a detached HEAD"}, expected ${branch}`;
    } else {
      givenDetail = `--worktree ${opts.worktree} is not a git worktree of this repo`;
    }
  }
  if (!wt && holder) {
    wt = holder.path;
    // A convention-path worktree left by an earlier run holds stale copies:
    // refresh it from this checkout like a freshly created one.
    created = wt === (await conventionPath());
    result.notes.push(
      `Using existing worktree ${wt} for ${branch}${givenDetail ? ` (${givenDetail})` : ""}.`,
    );
  }
  if (!wt) {
    const target = await conventionPath();
    const onRemote = reuseUrl ? true : await remoteHas(exec, repoRoot, branch);
    let failure = "";
    if (!target) {
      failure = "no SHIPWRIGHT_WORKTREE_DIR or HOME to place a worktree";
    } else {
      const add = await exec("git", [
        "-C",
        repoRoot,
        "worktree",
        "add",
        "-q",
        "-B",
        branch,
        target,
        onRemote ? `origin/${branch}` : defaultRef,
      ]);
      if (add.code === 0) {
        wt = target;
        created = true;
        result.notes.push(`Created worktree ${wt} for ${branch}.`);
      } else {
        failure = add.stderr.trim() || `exit ${add.code}`;
      }
    }
    if (!wt) {
      warn(
        `Docs PR not opened — no usable worktree for ${branch}: ${givenDetail || "no --worktree given"}; no existing worktree holds ${branch}; creating one failed (${failure}). Pushed nothing.`,
      );
      return null;
    }
  }

  const planDir = join(wt, "planning", opts.session);
  const names =
    opts.files.length > 0
      ? opts.files
      : standardFiles(
          fs,
          created ? join(repoRoot, "planning", opts.session) : planDir,
        );
  const staged: string[] = [];
  if (created) {
    // Only a worktree this script created lacks the files: copy them over.
    const srcDir = join(repoRoot, "planning", opts.session);
    fs.mkdirp(planDir);
    for (const name of names) {
      const src = join(srcDir, name);
      if (!fs.exists(src)) continue;
      fs.copy(src, join(planDir, name));
      staged.push(`planning/${opts.session}/${name}`);
    }
  } else {
    for (const name of names) {
      if (fs.exists(join(planDir, name)))
        staged.push(`planning/${opts.session}/${name}`);
    }
  }
  if (staged.length === 0) {
    warn(`Docs PR skipped — no planning files found in ${planDir}.`);
    return null;
  }
  // Stage only these files — never -A.
  for (const f of staged) {
    await exec("git", ["-C", wt, "add", f]);
  }

  let needCommit = true;
  // Scope every index check and the commit to these paths: a reused worktree
  // may hold unrelated content the caller staged, which must not ride along.
  const nothing = await exec("git", [
    "-C",
    wt,
    "diff",
    "--cached",
    "--quiet",
    "--",
    ...staged,
  ]);
  if (nothing.code === 0) {
    // Nothing new staged. If the caller already committed locally and the
    // branch is ahead of its base, still push; otherwise just record the URL.
    needCommit = false;
    const baseRef =
      reuseUrl || (await remoteHas(exec, wt, branch))
        ? `origin/${branch}`
        : defaultRef;
    const ahead = await exec("git", [
      "-C",
      wt,
      "rev-list",
      "--count",
      `${baseRef}..HEAD`,
    ]);
    if (!(Number(ahead.stdout.trim()) > 0)) return reuseUrl;
  }

  // Scan everything the push would carry: local commits not yet on the base
  // (a reused worktree can hold unpushed ones) plus the staged docs.
  const committed = await exec("git", ["-C", wt, "diff", `${defaultRef}..HEAD`]);
  const cached = needCommit
    ? await exec("git", ["-C", wt, "diff", "--cached", "--", ...staged])
    : { stdout: "" };
  if (SECRET_PATTERN.test(`${committed.stdout}\n${cached.stdout}`)) {
    warn(
      `Docs PR not opened — staged content matched a secret-pattern scan; scrub planning/${opts.session} and retry.`,
    );
    return null;
  }

  if (needCommit) {
    const commit = await exec("git", [
      "-C",
      wt,
      "commit",
      "-q",
      "-m",
      opts.title,
      "--",
      ...staged,
    ]);
    if (commit.code !== 0) {
      warn(`Docs PR not opened — commit failed: ${commit.stderr.trim()}`);
      return null;
    }
  }
  // An existing remote branch (open PR or explicit --branch) is fast-forwarded, never force-pushed.
  const pushArgs = [
    "-C",
    wt,
    "push",
    "-q",
    ...(reuseUrl || (await remoteHas(exec, wt, branch)) ? [] : ["-f"]),
    "-u",
    "origin",
    branch,
  ];
  const push = await exec("git", pushArgs);
  if (push.code !== 0) {
    warn(`Docs PR not opened — push failed: ${push.stderr.trim()}`);
    return null;
  }
  if (reuseUrl) return reuseUrl;

  await exec(
    "gh",
    [
      "label",
      "create",
      "shipwright",
      "--description",
      "Opened by a Shipwright agent",
      "--color",
      "4F8EF7",
      "--force",
    ],
    { cwd: wt },
  );
  const pr = await exec(
    "gh",
    [
      "pr",
      "create",
      "--head",
      branch,
      "--base",
      baseBranch,
      "--title",
      opts.title,
      "--body",
      opts.body,
      "--label",
      "shipwright",
    ],
    { cwd: wt },
  );
  const url = pr.stdout.trim().split("\n").pop() ?? "";
  if (pr.code !== 0 || !url) {
    warn(`Docs PR not opened — gh pr create failed: ${pr.stderr.trim()}`);
    return null;
  }
  return url;
}

async function remoteHas(
  exec: Exec,
  wt: string,
  branch: string,
): Promise<boolean> {
  const r = await exec("git", [
    "-C",
    wt,
    "branch",
    "-r",
    "--list",
    `origin/${branch}`,
  ]);
  return r.stdout.trim() !== "";
}

function standardFiles(fs: FsLike, dir: string): string[] {
  const out = ["PLAN.md", "PRODUCT-SPEC.md", "ROADMAP.md"];
  let entries: string[] = [];
  try {
    entries = fs.readDir(dir);
  } catch {
    /* no directory */
  }
  for (const e of entries.sort()) {
    if (/^SPEC-\d{4}\.md$/.test(e)) out.push(e);
  }
  return out;
}

async function recordPrUrl(
  url: string,
  docs: DocRef[],
  deps: Deps,
  result: Result,
  warn: (m: string) => void,
): Promise<void> {
  if (docs.length === 0) return;
  if (!deps.storeUrl || !deps.storeToken) {
    warn("prUrl not recorded — SHIPWRIGHT_TASK_STORE_URL/TOKEN unset.");
    return;
  }
  const base = deps.storeUrl.replace(/\/$/, "");
  for (const d of docs) {
    try {
      const r = await deps.fetch(`${base}/documents/${d.id}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${deps.storeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prUrl: url }),
      });
      if (r.ok) result.patched.push(d.id);
      else
        warn(`prUrl not recorded on ${d.kind} ${d.number} (HTTP ${r.status}).`);
    } catch (e) {
      warn(`prUrl not recorded on ${d.kind} ${d.number} — ${String(e)}`);
    }
  }
}

// ─── Production wiring ────────────────────────────────────────────────────────

export function buildProductionDeps(): Deps {
  return {
    exec: async (cmd, args, opts) => {
      const r = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: "utf8" });
      return {
        code: r.status ?? 1,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? (r.error ? String(r.error) : ""),
      };
    },
    fs: {
      exists: existsSync,
      mkdirp: (p) => {
        mkdirSync(p, { recursive: true });
      },
      copy: copyFileSync,
      readDir: readdirSync,
    },
    fetch: (url, init) => fetch(url, init),
    storeUrl: process.env.SHIPWRIGHT_TASK_STORE_URL,
    storeToken: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    env: process.env,
  };
}

async function main(): Promise<void> {
  const { options, errors } = parseArgs(process.argv.slice(2));
  for (const e of errors) process.stderr.write(`⚠ ${e}\n`);
  if (!options) {
    process.stdout.write("\n");
    return;
  }
  const result = await openDocsPr(options, buildProductionDeps());
  for (const n of result.notes) process.stderr.write(`note: ${n}\n`);
  for (const w of result.warnings) process.stderr.write(`⚠ ${w}\n`);
  process.stdout.write(`${result.url ?? ""}\n`);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`⚠ Docs PR not opened — ${String(e)}\n`);
    process.stdout.write("\n");
  });
}
