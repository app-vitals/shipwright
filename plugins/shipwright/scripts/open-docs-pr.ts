/**
 * plugins/shipwright/scripts/open-docs-pr.ts
 *
 * The one docs-PR step shared by /prd and /plan-session. It
 *   1. stages the session's planning files on a docs branch in a throwaway
 *      worktree (`git add -f`: planning/ is commonly gitignored),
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
 *     [--body "..."] [--file SPEC-0002.md]... --doc plan:1:ID [--doc spec:2:ID]...
 * `--file` names files inside planning/{S}/; with none, PLAN.md, PRODUCT-SPEC.md
 * and every SPEC-*.md that exists are used.
 * Env: SHIPWRIGHT_TASK_STORE_URL, SHIPWRIGHT_TASK_STORE_TOKEN.
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  mkdtemp(): string;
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
}

export interface Result {
  url: string | null;
  branch: string | null;
  /** Document ids whose prUrl was PATCHed successfully. */
  patched: string[];
  warnings: string[];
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

// ─── Core ─────────────────────────────────────────────────────────────────────

export async function openDocsPr(
  opts: Options,
  deps: Deps,
): Promise<Result> {
  const result: Result = {
    url: null,
    branch: null,
    patched: [],
    warnings: [],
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
  const root = await exec("git", ["rev-parse", "--show-toplevel"]);
  const repoRoot = root.stdout.trim();
  if (root.code !== 0 || !repoRoot) {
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
  const defaultRef = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : "origin/main";
  const baseBranch = defaultRef.replace(/^origin\//, "");

  // Reuse an OPEN docs PR; if the previous one merged or closed, move on to
  // docs/plan-{session}-2, -3, ... until one is open or unused.
  const prefix = `docs/plan-${opts.session}`;
  let branch = prefix;
  let reuseUrl: string | null = null;
  for (let n = 1; n < MAX_BRANCH_SUFFIX; n++) {
    const list = await exec("gh", [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "url,state",
    ]);
    const found = list.code === 0 ? parsePrList(list.stdout) : null;
    if (!found) break;
    if (found.state === "OPEN") {
      reuseUrl = found.url;
      break;
    }
    branch = `${prefix}-${n + 1}`;
  }
  result.branch = branch;

  const wt = join(fs.mkdtemp(), "docs-wt");
  const wtAdd = await exec("git", [
    "-C",
    repoRoot,
    "worktree",
    "add",
    "-q",
    "-B",
    branch,
    wt,
    reuseUrl ? `origin/${branch}` : defaultRef,
  ]);
  if (wtAdd.code !== 0) {
    warn(`Docs PR not opened — worktree failed: ${wtAdd.stderr.trim()}`);
    return null;
  }

  try {
    const srcDir = join(repoRoot, "planning", opts.session);
    const names = opts.files.length > 0 ? opts.files : standardFiles(fs, srcDir);
    const staged: string[] = [];
    fs.mkdirp(join(wt, "planning", opts.session));
    for (const name of names) {
      const src = join(srcDir, name);
      if (!fs.exists(src)) continue;
      fs.copy(src, join(wt, "planning", opts.session, name));
      staged.push(`planning/${opts.session}/${name}`);
    }
    if (staged.length === 0) {
      warn(`Docs PR skipped — no planning files found in planning/${opts.session}.`);
      return null;
    }
    // -f: planning/ is commonly gitignored. Stage only these files — never -A.
    for (const f of staged) {
      await exec("git", ["-C", wt, "add", "-f", f]);
    }

    const nothing = await exec("git", ["-C", wt, "diff", "--cached", "--quiet"]);
    if (nothing.code === 0) {
      // Already on the branch: an open PR still gets its URL recorded.
      return reuseUrl;
    }

    const diff = await exec("git", ["-C", wt, "diff", "--cached"]);
    if (SECRET_PATTERN.test(diff.stdout)) {
      warn(
        `Docs PR not opened — staged content matched a secret-pattern scan; scrub planning/${opts.session} and retry.`,
      );
      return null;
    }

    const commit = await exec("git", ["-C", wt, "commit", "-q", "-m", opts.title]);
    if (commit.code !== 0) {
      warn(`Docs PR not opened — commit failed: ${commit.stderr.trim()}`);
      return null;
    }
    // An open PR's branch is fast-forwarded, never force-pushed.
    const pushArgs = ["-C", wt, "push", "-q", ...(reuseUrl ? [] : ["-f"]), "-u", "origin", branch];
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
        "Opened autonomously by Shipwright",
        "--color",
        "1D76DB",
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
  } finally {
    try {
      await exec("git", ["-C", repoRoot, "worktree", "remove", "--force", wt]);
    } catch {
      /* best effort */
    }
  }
}

function standardFiles(fs: FsLike, dir: string): string[] {
  const out = ["PLAN.md", "PRODUCT-SPEC.md"];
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
      else warn(`prUrl not recorded on ${d.kind} ${d.number} (HTTP ${r.status}).`);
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
      mkdtemp: () => mkdtempSync(join(tmpdir(), "docs-pr-")),
      mkdirp: (p) => {
        mkdirSync(p, { recursive: true });
      },
      copy: copyFileSync,
      readDir: readdirSync,
    },
    fetch: (url, init) => fetch(url, init),
    storeUrl: process.env.SHIPWRIGHT_TASK_STORE_URL,
    storeToken: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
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
  for (const w of result.warnings) process.stderr.write(`⚠ ${w}\n`);
  process.stdout.write(`${result.url ?? ""}\n`);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`⚠ Docs PR not opened — ${String(e)}\n`);
    process.stdout.write("\n");
  });
}
