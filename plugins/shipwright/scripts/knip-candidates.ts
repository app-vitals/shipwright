/**
 * plugins/shipwright/scripts/knip-candidates.ts
 *
 * dead_exports candidates for the entropy patrol, from a pinned knip version.
 * They are candidates only: the scan confirms each one before it becomes a
 * finding. knip's unused files are ignored: they are mostly used by path or by
 * glob, so the scan keeps its own search for unreferenced_files.
 *
 * knip loads the repo's own config files, so dependencies are installed first
 * (lifecycle scripts off) when node_modules is missing, and both commands get a
 * minimal environment so repo code never sees the agent's tokens. The repo's
 * knip configuration is honored: no --include/--exclude is passed.
 *
 * A failed install or knip run is reported as `failed`, never as "no
 * candidates", so nothing is closed because of it. For the same reason an `ok`
 * result lists dead_exports in `skippedRules` when the repo's knip configuration
 * turns unused exports or types off (knip-enabled-types.mjs reports which are on).
 *
 * Exports: KNIP_VERSION, parseKnipReport, hasSourceFile, runCommand, scanRepo
 * CLI:
 *   bun knip-candidates.ts scan <repoDir>
 *       → {status: "ok", version, candidates: [{rule_id, file, symbol, line?}],
 *          skippedRules}
 *       | {status: "not_applicable", reason}
 *       | {status: "failed", error, skippedRules}
 *   Exit 0 for all three; 2 on a usage error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const KNIP_VERSION = "6.59.0";

const TIMEOUT_MS = 5 * 60_000;
const SOURCE_FILE = /\.[cm]?[jt]s$|\.[jt]sx$/;
const ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG"];
/** knip issue types that mean an export nothing imports. */
const EXPORT_TYPES = ["exports", "types", "nsExports", "nsTypes"];
/** The ones knip reports by default; the namespace types are opt-in. */
const DEFAULT_EXPORT_TYPES = ["exports", "types"];
const TYPES_REPORTER = join(import.meta.dir, "knip-enabled-types.mjs");
/** First lockfile present wins. */
const INSTALLS: Array<[lockfile: string, command: string]> = [
  ["bun.lock", "bun install --frozen-lockfile --ignore-scripts"],
  ["bun.lockb", "bun install --frozen-lockfile --ignore-scripts"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile --ignore-scripts"],
  ["yarn.lock", "yarn install --frozen-lockfile --ignore-scripts"],
  ["package-lock.json", "npm ci --ignore-scripts"],
  ["npm-shrinkwrap.json", "npm ci --ignore-scripts"],
];
/** Yarn 2+ rejects --ignore-scripts; its lockfile has a __metadata entry. */
const YARN_BERRY_INSTALL = "yarn install --immutable --mode=skip-build";
const YARN_BERRY_LOCK = /^__metadata:/m;

export interface Candidate {
  rule_id: "dead_exports";
  file: string;
  /** The suppression match key: the export name. */
  symbol: string;
  line?: number;
}

export interface KnipReport {
  candidates: Candidate[];
  /** Rules the repo's knip configuration kept knip from checking fully. */
  skippedRules: Candidate["rule_id"][];
}

export type ScanResult =
  | ({ status: "ok"; version: string } & KnipReport)
  | { status: "not_applicable"; reason: string }
  | { status: "failed"; error: string; skippedRules: Candidate["rule_id"][] };

export interface RunOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Throws when the command cannot be spawned or does not finish in time. */
export type CommandRunner = (cmd: string[], opts: RunOptions) => CommandResult;

export interface ScanDeps {
  run: CommandRunner;
  /** Whether a repo-root-relative path exists. */
  exists(rel: string): boolean;
  /** The text of a repo-root-relative file. */
  read(rel: string): string;
  /** Whether the repo has a JS/TS source file outside node_modules. */
  hasSource(): boolean;
  env: Record<string, string | undefined>;
}

function entries(value: unknown): Array<{ name: string; line?: unknown }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((e) => typeof e?.name === "string"))
    throw new Error("unexpected knip JSON shape");
  return value;
}

/**
 * Reads the two output lines: knip's JSON report, then knip-enabled-types.mjs's.
 * Throws on anything else.
 */
export function parseKnipReport(stdout: string): KnipReport {
  const [issues, report] = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  if (
    !Array.isArray(issues?.issues) ||
    typeof report?.report?.exports !== "boolean"
  )
    throw new Error("unexpected knip JSON shape");
  const found = new Map<string, Candidate>();
  for (const issue of issues.issues) {
    const file = issue?.file;
    if (typeof file !== "string") throw new Error("unexpected knip JSON shape");
    for (const type of EXPORT_TYPES)
      for (const { name, line } of entries(issue[type]))
        found.set([file, name].join("\0"), {
          rule_id: "dead_exports",
          file,
          symbol: name,
          ...(typeof line === "number" ? { line } : {}),
        });
  }
  return {
    // "\0" sorts first, so this orders by file, then symbol.
    candidates: [...found.keys()].sort().map((k) => found.get(k) as Candidate),
    skippedRules: DEFAULT_EXPORT_TYPES.every((t) => report.report[t] === true)
      ? []
      : ["dead_exports"],
  };
}

export function hasSourceFile(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((e) => {
    if (e.isFile()) return SOURCE_FILE.test(e.name);
    if (!e.isDirectory()) return false;
    if (e.name === "node_modules" || e.name === ".git") return false;
    return hasSourceFile(join(dir, e.name));
  });
}

export const runCommand: CommandRunner = ([bin, ...args], opts) => {
  const r = spawnSync(bin as string, args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status === null) throw new Error(`killed by ${r.signal}`);
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
};

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The first lines of a command's error output, short enough for a summary. */
function shortError(text: string): string {
  return text.trim().split("\n").slice(0, 3).join(" ").slice(0, 300);
}

/** Runs one command; throws, naming it, unless it exits with an accepted code. */
function step(
  cmd: string[],
  accepted: number[],
  opts: RunOptions,
  run: CommandRunner,
): string {
  const name = cmd.slice(0, 2).join(" ");
  let result: CommandResult;
  try {
    result = run(cmd, opts);
  } catch (e) {
    throw new Error(`${name}: ${shortError(messageOf(e))}`);
  }
  if (!accepted.includes(result.exitCode))
    throw new Error(
      `${name} exited ${result.exitCode}: ${shortError(result.stderr || result.stdout)}`,
    );
  return result.stdout;
}

function defaultDeps(repoDir: string): ScanDeps {
  return {
    run: runCommand,
    exists: (rel) => existsSync(join(repoDir, rel)),
    read: (rel) => readFileSync(join(repoDir, rel), "utf-8"),
    hasSource: () => hasSourceFile(repoDir),
    env: process.env,
  };
}

/** The install command for the repo's lockfile, if it has one. */
function installCommand(deps: ScanDeps): string[] | undefined {
  const install = INSTALLS.find(([lockfile]) => deps.exists(lockfile));
  if (!install) return undefined;
  const [lockfile, command] = install;
  const berry =
    lockfile === "yarn.lock" && YARN_BERRY_LOCK.test(deps.read(lockfile));
  return (berry ? YARN_BERRY_INSTALL : command).split(" ");
}

export function scanRepo(
  repoDir: string,
  deps: ScanDeps = defaultDeps(repoDir),
): ScanResult {
  try {
    if (!deps.exists("package.json"))
      return { status: "not_applicable", reason: "no root package.json" };
    if (!deps.hasSource())
      return { status: "not_applicable", reason: "no JS/TS source file" };

    const env = Object.fromEntries(
      ENV_KEYS.flatMap((k) => (deps.env[k] ? [[k, deps.env[k]]] : [])),
    );
    const opts = { cwd: repoDir, env, timeoutMs: TIMEOUT_MS };
    const install = deps.exists("node_modules")
      ? undefined
      : installCommand(deps);
    if (install) step(install, [0], opts, deps.run);

    // Exit 1 means knip found issues.
    const stdout = step(
      [
        "bunx",
        `knip@${KNIP_VERSION}`,
        "--reporter",
        "json",
        "--reporter",
        TYPES_REPORTER,
      ],
      [0, 1],
      opts,
      deps.run,
    );
    return {
      status: "ok",
      version: KNIP_VERSION,
      ...parseKnipReport(stdout),
    };
  } catch (e) {
    return {
      status: "failed",
      error: shortError(messageOf(e)),
      skippedRules: ["dead_exports"],
    };
  }
}

if (import.meta.main) {
  const [command, dir] = process.argv.slice(2);
  if (command !== "scan" || !dir) {
    process.stderr.write("Usage: bun knip-candidates.ts scan <repoDir>\n");
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(scanRepo(resolve(dir)))}\n`);
}
