/**
 * task-store/src/branches-config.ts
 *
 * Per-repo `.shipwright/branches.json` — `{"unbundled": ["branch", ...]}`.
 *
 * A branch listed under `unbundled` does not bundle its tasks into one PR:
 *   - ready.ts / blocked-by.ts: a same-branch pr_open/approved dependency no
 *     longer satisfies a task (the dependency must be merged, as for a
 *     cross-branch edge). The same-branch exclusivity guard is unaffected.
 *   - pull-request-service.ts: the PR block rollup looks only at the task
 *     that owns the PR, not every task linked to it.
 *
 * Config source: the task store is a Postgres-backed service with no GitHub
 * access and no per-repo config store of its own, so the file is read from a
 * directory the operator syncs, `SHIPWRIGHT_TASK_STORE_REPO_CONFIG_DIR`,
 * laid out as `<dir>/<org>/<repo>/.shipwright/branches.json` (i.e. a checkout
 * root per repo, the same repo-relative path the plugin's other
 * `.shipwright/*` contracts, e.g. coverage.json, use). With the variable
 * unset, or the file missing or empty, nothing is unbundled and behaviour is
 * unchanged. A malformed file is ignored with a warning, never a crash.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const BRANCHES_CONFIG_PATH = ".shipwright/branches.json";

/** Env var naming the directory holding per-repo checkouts' config. */
export const REPO_CONFIG_DIR_ENV = "SHIPWRIGHT_TASK_STORE_REPO_CONFIG_DIR";

const DEFAULT_TTL_MS = 60_000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** True when `branch` of `repo` is configured as not bundling its tasks. */
export type UnbundledLookup = (
  repo: string | null | undefined,
  branch: string | null | undefined,
) => boolean;

/** Never-unbundled lookup: today's behaviour. */
export const NEVER_UNBUNDLED: UnbundledLookup = () => false;

/**
 * Validates the file content. Returns the unbundled branch set; on any schema
 * violation returns an empty set and reports one warning.
 */
export function parseBranchesConfig(
  content: string,
  warn: (message: string) => void,
): ReadonlySet<string> {
  const ignore = (why: string): ReadonlySet<string> => {
    warn(`${BRANCHES_CONFIG_PATH}: ${why}; ignoring file`);
    return new Set();
  };
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch (e) {
    return ignore(`invalid JSON (${e instanceof Error ? e.message : e})`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return ignore("root must be an object");
  }
  const list = (data as Record<string, unknown>).unbundled;
  if (list === undefined) return new Set();
  if (!Array.isArray(list)) return ignore('"unbundled" must be an array');
  for (const entry of list) {
    if (typeof entry !== "string" || entry === "") {
      return ignore('"unbundled" entries must be non-empty strings');
    }
  }
  return new Set(list as string[]);
}

export interface UnbundledLookupOptions {
  /** Root dir of per-repo config; undefined disables the lookup. */
  rootDir?: string | undefined;
  /** Returns file content, or null when absent. May throw. */
  readFile?: (path: string) => string | null;
  now?: () => number;
  ttlMs?: number;
  warn?: (message: string) => void;
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Builds a synchronous, per-repo cached lookup over the config directory. */
export function createUnbundledLookup(
  opts: UnbundledLookupOptions,
): UnbundledLookup {
  const {
    rootDir,
    readFile = readIfPresent,
    now = Date.now,
    ttlMs = DEFAULT_TTL_MS,
    warn = (m) => console.warn(`[task-store] ${m}`),
  } = opts;
  if (!rootDir) return NEVER_UNBUNDLED;

  const cache = new Map<
    string,
    { at: number; branches: ReadonlySet<string> }
  >();

  const load = (repo: string): ReadonlySet<string> => {
    const hit = cache.get(repo);
    const t = now();
    if (hit && t - hit.at < ttlMs) return hit.branches;
    let branches: ReadonlySet<string> = new Set();
    try {
      const content = readFile(join(rootDir, repo, BRANCHES_CONFIG_PATH));
      if (content !== null && content.trim() !== "") {
        branches = parseBranchesConfig(content, (m) => warn(`${repo} ${m}`));
      }
    } catch (e) {
      warn(
        `${repo} ${BRANCHES_CONFIG_PATH}: unreadable (${e instanceof Error ? e.message : e}); ignoring file`,
      );
    }
    cache.set(repo, { at: t, branches });
    return branches;
  };

  return (repo, branch) => {
    if (!repo || !branch || !REPO_PATTERN.test(repo)) return false;
    return load(repo).has(branch);
  };
}

let defaultLookup: UnbundledLookup | undefined;

/**
 * Process-wide lookup backed by SHIPWRIGHT_TASK_STORE_REPO_CONFIG_DIR, used as
 * the default by ready.ts, blocked-by.ts and pull-request-service.ts.
 */
export const isUnbundledBranch: UnbundledLookup = (repo, branch) => {
  defaultLookup ??= createUnbundledLookup({
    rootDir: process.env[REPO_CONFIG_DIR_ENV],
  });
  return defaultLookup(repo, branch);
};
