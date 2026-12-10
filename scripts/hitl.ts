/**
 * scripts/hitl.ts
 * Human-in-the-loop dev runner — provisions a workspace (mirroring agent
 * setup.ts), boots task-store + admin, then loops: fetch the next ready
 * task → launch Claude Code with the right command.
 *
 * Usage:
 *   task hitl
 *   bun /path/to/shipwright/scripts/hitl.ts
 *
 * Workspace layout (mirrors ensureAgentHome):
 *   ~/.shipwright/
 *     workspace/          ← Claude Code's cwd
 *       repos/            ← SHIPWRIGHT_REPO_DIR (git clones, main branch;
 *                            repos listed in SHIPWRIGHT_HITL_REPOS are
 *                            auto-cloned via `gh repo clone` during preflight
 *                            if not already present)
 *       worktrees/        ← SHIPWRIGHT_WORKTREE_DIR (feature branches)
 *       state/reviews/
 *       .claude/
 *
 * Env overrides:
 *   SHIPWRIGHT_HITL_HOME          — root dir (default: ~/.shipwright)
 *   SHIPWRIGHT_HITL_HOST          — hostname for service URLs (default: "localhost")
 *   SHIPWRIGHT_HITL_REPOS         — comma-separated org/repo list for the hitl agent (default: none)
 *   SHIPWRIGHT_HITL_AUTHORS       — comma-separated GitHub usernames; when set, restricts review candidates to PRs authored by one of these logins (default: none, unfiltered). hitl.ts's local equivalent of the agent's reviewAuthorAllowlist config field, kept in sync on the persisted hitl agent record via PATCH.
 *   SHIPWRIGHT_HITL_POLL_INTERVAL — seconds between empty-queue polls (default: 60)
 *   SHIPWRIGHT_HITL_LOG_FILE      — path to tee console output to (default: ~/.shipwright/hitl.log)
 */

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { format } from "node:util";
import { computeMissingClones } from "@app-vitals/agent-lib/clone-plan";
import { FLOOR_TOOLS } from "@app-vitals/agent-runtime/claude";
import { installPlugins } from "@app-vitals/agent-runtime/setup";
import {
  createTaskStoreClient,
  getCurrentUser,
  ghGraphql,
  ghJson,
  parseCandidateId,
  resolveAllRepos,
} from "../agent/src/coding/check-helpers.ts";
import {
  buildProductionDeps as buildPatchDeps,
  type CheckPatchDeps,
  getPatchCandidates,
} from "../agent/src/coding/check-patch.ts";
import {
  buildProductionDeps as buildReviewDeps,
  type CheckReviewDeps,
  getReviewCandidates,
} from "../agent/src/coding/check-review.ts";
import {
  createPatchStateSnapshotter,
  evaluatePatchOutcome,
  type PatchStateSnapshot,
} from "../agent/src/coding/patch-outcome-check.ts";
import {
  selectNextWorkItem,
  type WorkPrCandidate,
  type WorkTaskCandidate,
} from "../agent/src/coding/work-selector.ts";
import {
  type ConsoleMethod,
  type LogFileTeeTarget,
  realLogFileTeeTarget,
  type WriteFn,
} from "./hitl-log-file-tee-target.ts";
import { DEV_ACCOUNT_ID } from "./seed-dev-account.ts";

// ---------------------------------------------------------------------------
// Allowed tools — FLOOR_TOOLS + web access, minus Bash/Agent (both can
// execute arbitrary commands; keep them behind the approval prompt).
// ---------------------------------------------------------------------------

export const HITL_ALLOWED_TOOLS = [
  ...new Set([...FLOOR_TOOLS, "WebSearch", "WebFetch"]),
];

// ---------------------------------------------------------------------------
// Paths — anchored to this script, not cwd
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dir, "..");

// ---------------------------------------------------------------------------
// Constants — mirrors dev-tmux.ts defaults; no env vars required
// ---------------------------------------------------------------------------

export const TASK_STORE_PORT = 3002;
export const ADMIN_PORT = 3001;
const DEV_TOKEN = "dev-task-store-admin-token";
const DEV_AGENT_TOKEN = "dev-task-store-hitl-token";
const DEV_ADMIN_API_KEY = "dev-hitl-admin-key";
const HITL_AGENT_NAME = "hitl";

const DUMMY_ENCRYPTION_KEY =
  "0000000000000000000000000000000000000000000000000000000000000000";
const DUMMY_SESSION_SECRET = "dev-session-secret-not-for-production-use!";

/**
 * Parses the comma-separated SHIPWRIGHT_HITL_REPOS env value into a list of
 * org/repo strings, trimming whitespace and dropping empty entries. Pure and
 * exported so parsing edge cases (undefined, empty string, stray commas /
 * whitespace) are unit-testable without touching process.env.
 */
export function parseHitlRepos(raw: string | undefined): string[] {
  return raw
    ? raw
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
    : [];
}

/**
 * Parses the comma-separated SHIPWRIGHT_HITL_AUTHORS env value into a list of
 * GitHub usernames, trimming whitespace and dropping empty entries. Mirrors
 * parseHitlRepos() exactly. reviewAuthorAllowlist is a real per-agent config
 * field (see admin's AgentRecord); hitl.ts is one particular caller that
 * sources its value from this env var, wires it into getReviewCandidates()
 * via CheckReviewDeps.isAuthorAllowed in runLoop(), and mirrors it onto the
 * persisted hitl agent record via ensureHitlAgent()'s PATCH.
 */
export function parseHitlAuthors(raw: string | undefined): string[] {
  return raw
    ? raw
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
    : [];
}

// ---------------------------------------------------------------------------
// Config — every env-derived value in one pure, injectable record
// ---------------------------------------------------------------------------

/**
 * The full env-derived configuration for a HITL run. Everything the bootstrap
 * sequence needs to plan its work: paths, ports, URLs, dev credentials, and
 * the repo/author allowlists. Assembled once by buildHitlConfig() so the
 * builders below stay pure functions of (config) rather than reaching into
 * process.env at module scope.
 */
export type HitlConfig = {
  repoRoot: string;
  hitlHome: string;
  workspace: string;
  reposDir: string;
  worktreesDir: string;
  claudeMdTemplate: string;
  repos: string[];
  authors: string[];
  pollIntervalS: number;
  host: string;
  taskStoreUrl: string;
  adminUrl: string;
  adminDatabaseUrl: string;
  taskStoreDatabaseUrl: string;
  logFilePath: string;
};

/**
 * Builds the HitlConfig from an env bag, the user's home dir, and the repo
 * root. Pure and exported so the env→config mapping (defaults, overrides, the
 * USER-prefixed Postgres URLs) is unit-testable without touching process.env
 * or the real filesystem.
 */
export function buildHitlConfig(
  env: Record<string, string | undefined>,
  homeDir: string,
  repoRoot: string,
): HitlConfig {
  const hitlHome = env.SHIPWRIGHT_HITL_HOME ?? join(homeDir, ".shipwright");
  const workspace = join(hitlHome, "workspace");
  const host = env.SHIPWRIGHT_HITL_HOST ?? "localhost";
  const dbUser = env.USER ?? "";
  const dbPrefix = dbUser ? `${dbUser}@` : "";

  return {
    repoRoot,
    hitlHome,
    workspace,
    reposDir: join(workspace, "repos"),
    worktreesDir: join(workspace, "worktrees"),
    claudeMdTemplate: join(
      repoRoot,
      "agent",
      "workspace",
      "CLAUDE-HITL.md.template",
    ),
    repos: parseHitlRepos(env.SHIPWRIGHT_HITL_REPOS),
    authors: parseHitlAuthors(env.SHIPWRIGHT_HITL_AUTHORS),
    pollIntervalS: Number(env.SHIPWRIGHT_HITL_POLL_INTERVAL ?? "60"),
    host,
    taskStoreUrl: `http://${host}:${TASK_STORE_PORT}`,
    adminUrl: `http://${host}:${ADMIN_PORT}`,
    adminDatabaseUrl: `postgresql://${dbPrefix}localhost:5432/shipwright_dev`,
    taskStoreDatabaseUrl: `postgresql://${dbPrefix}localhost:5432/shipwright_task_store_dev`,
    logFilePath: env.SHIPWRIGHT_HITL_LOG_FILE ?? join(hitlHome, "hitl.log"),
  };
}

const CONFIG = buildHitlConfig(process.env, homedir(), REPO_ROOT);

const WORKSPACE = CONFIG.workspace;
const REPOS_DIR = CONFIG.reposDir;
const WORKTREES_DIR = CONFIG.worktreesDir;
const TASK_STORE_URL = CONFIG.taskStoreUrl;
const ADMIN_URL = CONFIG.adminUrl;
const HITL_REPOS = CONFIG.repos;
const HITL_AUTHORS = CONFIG.authors;
const POLL_INTERVAL_S = CONFIG.pollIntervalS;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg: string) {
  console.log(`[hitl] ${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Log file tee — mirrors in-process console output (this file's own [hitl]
// lines, plus in-process [check-review]/[check-patch] traces from modules
// called directly inside runLoop()) to a log file, without disturbing the
// terminal. See installLogFileTee() for the real-I/O wiring.
// ---------------------------------------------------------------------------

/**
 * Builds a replacement `write` function that calls `original` first
 * (preserving the real terminal output, side effects, and return value —
 * i.e. backpressure signaling isn't broken) and then forwards the chunk's
 * string form to `appendLine` (the file sink). Pure — takes both
 * dependencies as arguments, so it's unit-testable with fakes instead of
 * real process.stdout/stderr.
 */
export function createTeeWriter(
  original: WriteFn,
  appendLine: (line: string) => void,
): WriteFn {
  return (chunk, ...args) => {
    const result = original(chunk, ...args);
    appendLine(chunk.toString());
    return result;
  };
}

/**
 * Real-I/O glue (fs half): ensures the log file's parent dir exists, opens
 * an append sink, and returns an `appendLine` function that writes a line
 * to it prefixed with an ISO timestamp. Split out from installLogFileTee()
 * so the actual filesystem behavior (dir creation, append semantics,
 * timestamp formatting) can be exercised in-process against a real tmpdir —
 * no global patching involved, so it's safe to unit-test directly (unlike
 * the console/stream monkey-patching in installLogFileTee(), which needs a
 * subprocess to test safely — see hitl.integration.test.ts).
 *
 * This is a best-effort logging feature, not a load-bearing one — a
 * transient log-write failure (unwritable dir, full disk, remounted
 * read-only volume) must not take down the whole long-running HITL runner.
 * An `'error'` listener on the write stream is required for that: Node/Bun
 * streams throw and crash the process on an unhandled `'error'` event
 * otherwise. `onSinkError` defaults to the real (unwrapped) console.error,
 * captured/bound at call time — before installLogFileTee() (the sole
 * caller) has had a chance to monkey-patch console.error via
 * buildTeeConsoleMethod(), so this can never recurse into the tee it's
 * reporting a failure of. Callers/tests can still override it explicitly.
 */
export function createAppendLineSink(
  path: string,
  onSinkError: (err: Error) => void = console.error.bind(console),
): (line: string) => void {
  mkdirSync(dirname(path), { recursive: true });
  const sink = createWriteStream(path, { flags: "a" });
  sink.on("error", (err) => {
    onSinkError(
      new Error(`[hitl] log file tee: write failed for ${path}: ${err}`),
    );
  });
  return (line: string) => {
    sink.write(`${new Date().toISOString()} ${line}`);
  };
}

/**
 * Pure builder for a single replacement console method (log/warn/error):
 * calls `original` first (unchanged terminal output), then appendLine with
 * the util.format()-rendered message. Split out from installLogFileTee() so
 * the wrapping behavior — including the format() call, which
 * createTeeWriter() doesn't cover since console methods aren't
 * Writable#write-shaped — is exercisable in-process without patching the
 * real console object.
 *
 * Bun's console implementation writes directly to the underlying fd rather
 * than calling process.stdout.write()/process.stderr.write() (confirmed
 * empirically — patching only the stream `write` methods does not intercept
 * console.log in Bun, unlike Node). Since this file's log() helper and
 * check-review.ts's logSkippedCandidacy() (called directly inside runLoop())
 * both go through console.log, console.log/warn/error need their own
 * wrapping here — not just the stream writes above — so in-process console
 * output from any module is actually captured.
 */
export function buildTeeConsoleMethod(
  original: ConsoleMethod,
  appendLine: (line: string) => void,
): ConsoleMethod {
  return (...args: unknown[]) => {
    original(...args);
    appendLine(`${format(...args)}\n`);
  };
}

/**
 * Builds the log file's append sink via createAppendLineSink() and
 * monkey-patches `target`'s stdout/stderr write functions and console.log/
 * warn/error via createTeeWriter()/buildTeeConsoleMethod() so any direct
 * write to either stream, or any console call, lands in the log file too.
 * Terminal output is unaffected.
 *
 * `target` defaults to the real process/console (realLogFileTeeTarget) — the
 * entrypoint calls this with no second argument. Tests inject a fake target
 * backed by plain in-memory functions instead, so this entire function,
 * including the double-invocation guard and the wrapping/assignment
 * sequencing, is exercisable in-process (see hitl.unit.test.ts) — unlike the
 * pre-refactor version, which needed a real subprocess (hitl.integration.test.ts)
 * to test anything beyond the pure builders it called.
 *
 * Guarded against double-invocation: a second call would double-wrap
 * stdout/stderr write and console.log (each wrapping the already-wrapped
 * version from the first call), causing duplicate log lines. Only called
 * once today (at top-level entrypoint startup), but the guard makes that
 * safe against future regressions.
 */
let logFileTeeInstalled = false;

export function installLogFileTee(
  path: string,
  target: LogFileTeeTarget = realLogFileTeeTarget,
): void {
  if (logFileTeeInstalled) return;
  logFileTeeInstalled = true;
  const appendLine = createAppendLineSink(path);
  for (const stream of ["stdout", "stderr"] as const) {
    target.setStreamWrite(
      stream,
      createTeeWriter(target.getStreamWrite(stream), appendLine),
    );
  }
  for (const method of ["log", "warn", "error"] as const) {
    target.setConsoleMethod(
      method,
      buildTeeConsoleMethod(target.getConsoleMethod(method), appendLine),
    );
  }
}

async function waitForHealth(url: string, label: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        log(`${label} healthy`);
        return;
      }
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(`${label} did not become healthy within 30s`);
}

// ---------------------------------------------------------------------------
// Workspace provisioning — mirrors @app-vitals/agent-runtime setup.ts ensureAgentHome()
// ---------------------------------------------------------------------------

/**
 * Pure planning step for provisionWorkspace(): given the set of dirs the
 * workspace needs and an injectable existence check, report which dirs are
 * missing and whether CLAUDE.md still needs to be seeded.
 * Kept side-effect free so it's unit-testable without touching the real
 * filesystem.
 */
export function computeProvisionPlan(
  dirs: string[],
  claudeMdPath: string,
  exists: (path: string) => boolean,
): {
  missingDirs: string[];
  needsClaudeMd: boolean;
} {
  return {
    missingDirs: dirs.filter((dir) => !exists(dir)),
    needsClaudeMd: !exists(claudeMdPath),
  };
}

// ---------------------------------------------------------------------------
// Bootstrap step builders — pure planners, mirroring dev-tmux.ts's
// buildStackCommands()/runStack() split. Each builder returns the ORDERED
// sequence of steps the bootstrap will perform; runSteps() drives them
// through an injected executor. Tests assert the sequence without spawning
// processes, touching the filesystem, or booting services.
// ---------------------------------------------------------------------------

type HitlStepKind =
  | "mkdir"
  | "seed-file"
  | "clone"
  | "install-plugins"
  | "exec";

/** One planned step in the HITL bootstrap sequence. */
export type HitlStep = {
  kind: HitlStepKind;
  /** Human-readable label, also used for the failure message on exec steps. */
  label: string;
  /**
   * Progress message logged before a clone/exec step runs (e.g. "cloning
   * {repo} into {dest}..."). Distinct from `label`, which is phrased as a
   * failure message ("X failed") and would read oddly printed up front.
   * Steps that don't need start-of-step visibility (mkdir, seed-file,
   * install-plugins) omit it.
   */
  startLabel?: string;
  /** Target directory (mkdir) or destination file (seed-file). */
  path?: string;
  /** Source template path for seed-file steps. */
  templatePath?: string;
  /** argv for clone/exec steps. */
  argv?: string[];
  /** Working directory for clone/exec steps. */
  cwd?: string;
  /** Env overrides layered onto the base env for exec steps. */
  env?: Record<string, string>;
};

/** Runs a single planned step. Injected so tests can record instead of act. */
type StepExecFn = (step: HitlStep) => void | Promise<void>;

/**
 * Plans the workspace provisioning steps: the dirs to create and the template
 * files to seed. Pure — takes an injectable existence check and returns the
 * steps rather than performing them.
 */
export function buildProvisionSteps(
  cfg: HitlConfig,
  exists: (path: string) => boolean,
): HitlStep[] {
  const dirs = [
    cfg.workspace,
    cfg.reposDir,
    cfg.worktreesDir,
    join(cfg.workspace, "state", "reviews"),
    join(cfg.workspace, ".claude"),
  ];
  const claudeMd = join(cfg.workspace, "CLAUDE.md");

  const plan = computeProvisionPlan(dirs, claudeMd, exists);
  const steps: HitlStep[] = plan.missingDirs.map((dir) => ({
    kind: "mkdir",
    label: `mkdir ${dir}`,
    path: dir,
  }));

  if (plan.needsClaudeMd) {
    steps.push({
      kind: "seed-file",
      label: "seeded CLAUDE.md",
      path: claudeMd,
      templatePath: cfg.claudeMdTemplate,
    });
  }

  return steps;
}

/**
 * Plans the auto-clone steps for any configured repo not already present
 * under reposDir. Pure — wraps computeMissingClones() into executable steps.
 */
export function buildCloneSteps(
  cfg: HitlConfig,
  exists: (path: string) => boolean,
): HitlStep[] {
  return computeMissingClones(cfg.repos, cfg.reposDir, exists).map(
    ({ repo, dest }) => ({
      kind: "clone" as const,
      label: `gh repo clone failed for ${repo}`,
      startLabel: `cloning ${repo} into ${dest}...`,
      argv: ["gh", "repo", "clone", repo, dest],
      cwd: cfg.repoRoot,
    }),
  );
}

/**
 * Plans the schema/seed steps: prisma generate + migrate for the task-store,
 * migrate for admin (its generated client ships in @app-vitals/agent-admin),
 * plus the admin token seed between them.
 * Ordering matters — the token seed runs against an already-migrated
 * task-store DB, and admin migrates last.
 */
export function buildMigrationSteps(cfg: HitlConfig): HitlStep[] {
  // task-store uses a single prisma/schema.prisma file. admin passes no
  // --schema: its schema and migrations ship in @app-vitals/agent-admin and
  // admin/prisma.config.ts points the CLI at them.
  const prismaArgs = (
    cmd: "generate" | "deploy",
    schema?: string,
  ): string[] => {
    const schemaArg = schema ? [`--schema=${schema}`] : [];
    return cmd === "generate"
      ? ["bunx", "prisma", "generate", ...schemaArg]
      : ["bunx", "prisma", "migrate", "deploy", ...schemaArg];
  };

  return [
    {
      kind: "exec",
      label: "task-store prisma generate failed",
      startLabel: "running task-store prisma generate...",
      argv: prismaArgs("generate", "prisma/schema.prisma"),
      cwd: join(cfg.repoRoot, "task-store"),
    },
    {
      kind: "exec",
      label: "task-store migrate failed",
      startLabel: "running task-store prisma migrate...",
      argv: prismaArgs("deploy", "prisma/schema.prisma"),
      cwd: join(cfg.repoRoot, "task-store"),
      env: { DATABASE_URL_SHIPWRIGHT_TASK_STORE: cfg.taskStoreDatabaseUrl },
    },
    buildTokenSeedStep(cfg, DEV_TOKEN),
    {
      kind: "exec",
      label: "admin migrate failed",
      startLabel: "running admin prisma migrate...",
      argv: prismaArgs("deploy"),
      cwd: join(cfg.repoRoot, "admin"),
      env: { DATABASE_URL_SHIPWRIGHT_ADMIN: cfg.adminDatabaseUrl },
    },
    // The task store gives an agent with no account no access, so the hitl
    // agent needs an active account to be assigned to (ensureHitlAgent).
    {
      kind: "exec",
      label: "admin account seed failed",
      startLabel: `seeding admin account "${DEV_ACCOUNT_ID}"...`,
      argv: [
        "bun",
        "run",
        join(cfg.repoRoot, "scripts", "seed-dev-account.ts"),
        "--db-url",
        cfg.adminDatabaseUrl,
      ],
      cwd: cfg.repoRoot,
    },
  ];
}

/**
 * Plans a task-store token seed. Used twice: once during preflight for the
 * admin token (no agent id), and again after ensureHitlAgent() resolves an
 * agent id so the agent token is repo-scoped.
 */
export function buildTokenSeedStep(
  cfg: HitlConfig,
  token: string,
  agentId?: string,
): HitlStep {
  return {
    kind: "exec",
    label: agentId ? "agent token seed failed" : "admin token seed failed",
    startLabel: agentId
      ? `seeding task-store agent token (agentId: ${agentId})...`
      : "seeding task-store admin token...",
    argv: [
      "bun",
      "run",
      join(cfg.repoRoot, "scripts", "seed-task-store-token.ts"),
      "--db-url",
      cfg.taskStoreDatabaseUrl,
      "--token",
      token,
      ...(agentId ? ["--agent-id", agentId] : []),
    ],
    cwd: cfg.repoRoot,
  };
}

/**
 * Plans the complete preflight sequence in execution order:
 * provision → clone → install plugins → migrate/seed. This is the
 * clone→seed half of the bootstrap, as one assertable list.
 */
export function buildPreflightSteps(
  cfg: HitlConfig,
  exists: (path: string) => boolean,
): HitlStep[] {
  return [
    ...buildProvisionSteps(cfg, exists),
    ...buildCloneSteps(cfg, exists),
    { kind: "install-plugins", label: "installing shipwright plugin..." },
    ...buildMigrationSteps(cfg),
  ];
}

/** Drives a planned step sequence through an injected executor, in order. */
export async function runSteps(
  steps: HitlStep[],
  exec: StepExecFn,
): Promise<HitlStep[]> {
  for (const step of steps) {
    await exec(step);
  }
  return steps;
}

/**
 * The real executor: performs a planned step's I/O. Used only by the
 * entrypoint — tests inject a recording executor instead.
 */
async function execStep(step: HitlStep): Promise<void> {
  switch (step.kind) {
    case "mkdir":
      mkdirSync(step.path as string, { recursive: true });
      return;
    case "seed-file": {
      const template = readFileSync(step.templatePath as string, "utf8");
      writeFileSync(step.path as string, template, { flag: "wx" });
      log(step.label);
      return;
    }
    case "install-plugins":
      log(step.label);
      await installPlugins();
      return;
    case "clone":
    case "exec": {
      if (step.startLabel) log(step.startLabel);
      const result = Bun.spawnSync(step.argv as string[], {
        cwd: step.cwd,
        ...(step.env ? { env: { ...process.env, ...step.env } } : {}),
        stdout: "inherit",
        stderr: "inherit",
      });
      if (result.exitCode !== 0) throw new Error(step.label);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Preflight: workspace + migrations + token seed
// ---------------------------------------------------------------------------

/**
 * Drives the preflight step sequence through an injected executor. Defaults
 * to the real (CONFIG-derived) step plan and the real execStep executor —
 * the entrypoint below calls this with no arguments. Tests inject an
 * explicit step list and a recording/fake executor instead, so the
 * composition (provision → clone → install-plugins → migrate, propagating
 * an executor failure the same way runSteps() does) is assertable without
 * touching the filesystem, gh, or prisma.
 */
export async function runPreflight(
  steps: HitlStep[] = buildPreflightSteps(CONFIG, existsSync),
  exec: StepExecFn = execStep,
): Promise<void> {
  await runSteps(steps, exec);
  log(`workspace provisioned: ${WORKSPACE}`);
}

// ---------------------------------------------------------------------------
// Service spawning
// ---------------------------------------------------------------------------

type ServiceHandle = {
  label: string;
  proc: ReturnType<typeof Bun.spawn>;
};

/** A service the bootstrap boots: what to run, where, and with what env. */
type ServiceSpec = {
  label: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
};

/**
 * Plans the boot step: the exact argv, cwd, and fully-resolved env for the
 * task-store and admin services, layered onto a caller-supplied base env.
 * Pure — mirrors buildClaudeSpawnEnv()'s overlay contract, so the boot
 * sequence is assertable without spawning long-running processes.
 */
export function buildServiceSpecs(
  cfg: HitlConfig,
  baseEnv: Record<string, string | undefined>,
): ServiceSpec[] {
  const base = Object.fromEntries(
    Object.entries(baseEnv).filter(([, v]) => v !== undefined),
  ) as Record<string, string>;

  return [
    {
      label: "task-store",
      argv: ["bun", "run", join(cfg.repoRoot, "task-store", "src", "main.ts")],
      cwd: cfg.repoRoot,
      env: {
        ...base,
        PORT: String(TASK_STORE_PORT),
        DATABASE_URL_SHIPWRIGHT_TASK_STORE: cfg.taskStoreDatabaseUrl,
        TASK_STORE_SEED_ADMIN_TOKEN: DEV_TOKEN,
        SHIPWRIGHT_TASK_STORE_AGENTS_URL: cfg.adminUrl,
        SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY: DEV_ADMIN_API_KEY,
      },
    },
    {
      label: "admin",
      argv: ["bun", join(cfg.repoRoot, "admin", "src", "main.ts")],
      cwd: cfg.repoRoot,
      env: {
        ...base,
        PORT: String(ADMIN_PORT),
        DATABASE_URL_SHIPWRIGHT_ADMIN: cfg.adminDatabaseUrl,
        SHIPWRIGHT_ENCRYPTION_KEY: DUMMY_ENCRYPTION_KEY,
        SHIPWRIGHT_SESSION_SECRET: DUMMY_SESSION_SECRET,
        ADMIN_DEV_AUTH: "true",
        SHIPWRIGHT_ADMIN_API_KEYS: `hitl:${DEV_ADMIN_API_KEY}:*`,
        SHIPWRIGHT_TASK_STORE_URL: cfg.taskStoreUrl,
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: DEV_TOKEN,
      },
    },
  ];
}

/**
 * Injectable process spawner so tests can supply a fake instead of
 * Bun.spawn. Loosely typed (vs. Bun's exact overload set) since callers only
 * need argv/cwd in, a proc-like handle out — tests return a minimal
 * `{ kill }` stand-in rather than a real subprocess.
 */
type SpawnLike = (
  argv: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    stdout?: string;
    stderr?: string;
  },
) => { kill: (signal?: string) => void };

/**
 * Boots the task-store and admin services via an injected spawner. Defaults
 * to the real Bun.spawn — the entrypoint calls this with no arguments. Tests
 * inject a recording fake so the two ServiceSpecs built by buildServiceSpecs()
 * are asserted to actually get spawned, in order, without starting real
 * long-running processes.
 */
export function startServices(spawn: SpawnLike = Bun.spawn): ServiceHandle[] {
  return buildServiceSpecs(CONFIG, process.env).map((spec) => ({
    label: spec.label,
    proc: spawn(spec.argv, {
      cwd: spec.cwd,
      env: spec.env,
      stdout: "inherit",
      stderr: "inherit",
    }),
  }));
}

function killServices(handles: ServiceHandle[]): void {
  for (const h of handles) {
    try {
      h.proc.kill("SIGINT");
    } catch {
      // already dead
    }
  }
}

// ---------------------------------------------------------------------------
// Agent record — ensure the "hitl" agent exists in the admin service so the
// task-store scope resolver can look up its repos.
// ---------------------------------------------------------------------------

/** GET /agents list-summary shape (AgentSummarySchema) — no `repos` field. */
interface AgentSummary {
  id: string;
  name: string;
  selfHosted: boolean;
}

/** GET/PATCH /agents/:id full-record shape — includes `repos` and `reviewAuthorAllowlist`. */
interface AgentRecord {
  id: string;
  name: string;
  repos: string[];
  reviewAuthorAllowlist: string[];
  /** null = unassigned: the task store gives such an agent no access. */
  accountId?: string | null;
}

/** Fields ensureHitlAgent() may PATCH onto the hitl agent. */
type HitlAgentPatch = {
  repos?: string[];
  reviewAuthorAllowlist?: string[];
  accountId?: string;
};

/** Injectable fetch type so tests can supply a double instead of real network calls. */
type FetchLike = typeof fetch;

/** Specialty the hitl agent is created as — mirrors the retired JSON API's default. */
const HITL_AGENT_TYPE = "coding";

/**
 * Pulls the `admin_session` cookie out of a Set-Cookie response header and
 * returns it as a ready-to-send `Cookie` header value (or null when absent).
 * Pure + exported so the header parsing is unit-testable without a live admin
 * service.
 */
export function parseAdminSessionCookie(
  setCookie: string | null | undefined,
): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(/(?:^|[,;]\s*)admin_session=([^;,]+)/);
  return match ? `admin_session=${match[1]}` : null;
}

/**
 * Extracts the created agent's id from POST /admin/agents' 302 Location.
 * On success the form redirects to `/admin/agents/:id` (optionally with a
 * `?warning=…` query); every failure mode redirects back to
 * `/admin/agents/new?error=…`, which yields null. Pure + exported for tests.
 */
export function parseCreatedAgentId(
  location: string | null | undefined,
): string | null {
  if (!location) return null;
  const path = location.split("?")[0];
  const match = path.match(/\/admin\/agents\/([^/]+)\/?$/);
  if (!match || match[1] === "new") return null;
  return match[1];
}

/**
 * Creates the `hitl` agent via the admin console's HTML form endpoint
 * (`POST /admin/agents`) — the sole supported agent-creation path since the
 * `POST /agents` JSON API was retired (ABF-3.2).
 *
 * That route is session-gated (`createUIAuthMiddleware`), not Bearer-gated,
 * so we first mint an admin session through the dev auto-login route. hitl's
 * own admin service enables it (`ADMIN_DEV_AUTH=true`, see
 * buildServiceSpecs) and it is hard-blocked in production, so this stays a
 * local-dev-only affordance.
 *
 * Only `name` + `type` are submitted (omitting `runtime` means self-hosted —
 * exactly what the retired JSON call sent); `repos`/`reviewAuthorAllowlist`
 * are applied by the caller's follow-up PATCH, as before.
 */
async function createHitlAgent(fetchImpl: FetchLike): Promise<string | null> {
  const loginRes = await fetchImpl(`${ADMIN_URL}/admin/dev-login`, {
    redirect: "manual",
  });
  const cookie = parseAdminSessionCookie(loginRes.headers.get("set-cookie"));
  if (!cookie) {
    log(
      `warning: dev-login returned no admin session (${loginRes.status}) — cannot create hitl agent; create one at ${ADMIN_URL}/admin/agents/new`,
    );
    return null;
  }

  const createRes = await fetchImpl(`${ADMIN_URL}/admin/agents`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      name: HITL_AGENT_NAME,
      type: HITL_AGENT_TYPE,
      accountId: DEV_ACCOUNT_ID,
    }).toString(),
    redirect: "manual",
  });

  const location = createRes.headers.get("location");
  const createdId = parseCreatedAgentId(location);
  if (!createdId) {
    log(
      `warning: failed to create hitl agent via POST /admin/agents (${createRes.status}${location ? ` → ${location}` : ""}) — scope resolver may not work`,
    );
    return null;
  }
  return createdId;
}

/** Order-independent array-equality check — same semantics for repos and reviewAuthorAllowlist. */
function sameMembers(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * PATCHes whichever of `repos`/`reviewAuthorAllowlist` are provided onto the
 * hitl agent record in a single request (PATCH /agents/:id accepts a
 * partial body — omitted fields are left unchanged).
 */
async function patchHitlAgent(
  agentId: string,
  fields: HitlAgentPatch,
  fetchImpl: FetchLike,
  headers: Record<string, string>,
): Promise<void> {
  const patchRes = await fetchImpl(`${ADMIN_URL}/agents/${agentId}`, {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  if (patchRes.ok) {
    if (fields.repos !== undefined) {
      log(`updated hitl agent repos: ${fields.repos.join(", ")}`);
    }
    if (fields.reviewAuthorAllowlist !== undefined) {
      log(
        `updated hitl agent reviewAuthorAllowlist: ${fields.reviewAuthorAllowlist.join(", ")}`,
      );
    }
    if (fields.accountId !== undefined) {
      log(`assigned hitl agent to account "${fields.accountId}"`);
    }
  } else {
    log(`warning: failed to update hitl agent (${patchRes.status})`);
  }
}

export async function ensureHitlAgent(
  fetchImpl: FetchLike = fetch,
  repos: string[] = HITL_REPOS,
  authors: string[] = HITL_AUTHORS,
): Promise<string | null> {
  const headers = { Authorization: `Bearer ${DEV_ADMIN_API_KEY}` };

  const listRes = await fetchImpl(`${ADMIN_URL}/agents`, { headers });
  if (!listRes.ok) {
    log(
      `warning: could not list agents (${listRes.status}) — scope resolver may not work`,
    );
    return null;
  }
  const agents: AgentSummary[] = await listRes.json();
  const existingSummary = agents.find((a) => a.name === HITL_AGENT_NAME);

  if (existingSummary) {
    // The list response has no `repos`/`reviewAuthorAllowlist` fields —
    // fetch the full record so we can compare against the desired values.
    const getRes = await fetchImpl(
      `${ADMIN_URL}/agents/${existingSummary.id}`,
      {
        headers,
      },
    );
    if (!getRes.ok) {
      log(
        `warning: could not fetch hitl agent detail (${getRes.status}) — scope resolver may not work`,
      );
      return existingSummary.id;
    }
    const existing: AgentRecord = await getRes.json();

    const reposMatch = sameMembers(existing.repos, repos);
    const authorsMatch = sameMembers(
      existing.reviewAuthorAllowlist ?? [],
      authors,
    );

    const patchFields: HitlAgentPatch = {};
    if (!reposMatch && repos.length > 0) patchFields.repos = repos;
    if (!authorsMatch && authors.length > 0)
      patchFields.reviewAuthorAllowlist = authors;
    // An agent created before accounts were required has none; an account
    // someone chose on purpose is left alone.
    if (existing.accountId === null) patchFields.accountId = DEV_ACCOUNT_ID;

    if (Object.keys(patchFields).length > 0) {
      await patchHitlAgent(existing.id, patchFields, fetchImpl, headers);
    } else {
      log(
        `hitl agent exists (id: ${existing.id}, repos: ${existing.repos.join(", ") || "none"}, reviewAuthorAllowlist: ${(existing.reviewAuthorAllowlist ?? []).join(", ") || "none"})`,
      );
    }
    return existing.id;
  }

  const createdId = await createHitlAgent(fetchImpl);
  if (!createdId) return null;

  // The create form only carries `name`/`type` — persist
  // `repos`/`reviewAuthorAllowlist` via a follow-up PATCH (mirrors the
  // existing-agent-mismatch branch above).
  const patchFields: HitlAgentPatch = {};
  if (repos.length > 0) patchFields.repos = repos;
  if (authors.length > 0) patchFields.reviewAuthorAllowlist = authors;
  if (Object.keys(patchFields).length > 0) {
    await patchHitlAgent(createdId, patchFields, fetchImpl, headers);
  }
  log(
    `created hitl agent (id: ${createdId}, repos: ${repos.join(", ") || "none"}, reviewAuthorAllowlist: ${authors.join(", ") || "none"})`,
  );
  return createdId;
}

async function seedAgentToken(agentId: string): Promise<void> {
  log(`seeding task-store agent token (agentId: ${agentId})...`);
  await execStep(buildTokenSeedStep(CONFIG, DEV_AGENT_TOKEN, agentId));
}

// ---------------------------------------------------------------------------
// Task loop
// ---------------------------------------------------------------------------

export interface Task {
  id: string;
  title: string;
  status: string;
  hitl?: boolean;
  createdAt?: string;
}

/**
 * Pure response-shape parsing for fetchReadyTasks(): tolerates a missing or
 * malformed `tasks` field so callers get [] rather than throwing.
 */
export function parseTasksResponse(data: unknown): Task[] {
  if (
    data &&
    typeof data === "object" &&
    Array.isArray((data as { tasks?: unknown }).tasks)
  ) {
    return (data as { tasks: Task[] }).tasks;
  }
  return [];
}

/**
 * Picks the command to launch for a given ready task: HITL tasks route to
 * /shipwright:hitl, everything else to the standard autonomous dev-task flow.
 */
export function buildTaskCommand(task: Pick<Task, "id" | "hitl">): string {
  return task.hitl
    ? `/shipwright:hitl ${task.id}`
    : `/shipwright:dev-task ${task.id}`;
}

/**
 * Picks the command to launch for a claimed PR candidate, stamping the
 * orchestrator pre-claim marker the review/patch commands consume so they
 * skip their own redundant self-claim (CBD-1.4/1.5). Pure — the claim itself
 * happens in runLoop(); this only formats the resulting dispatch.
 */
export function buildPrCommand(
  prId: string,
  phase: string,
  claim: { id: string; commitSha: string },
): string {
  const marker = `[preclaim:${claim.id}:${claim.commitSha}]`;
  const command = phase === "review" ? "review" : "patch";
  return `/shipwright:${command} ${prId} ${marker}`;
}

/**
 * Polls the task-store for ready tasks via an injected fetch. Defaults to
 * the real global fetch — the entrypoint (runLoop()) calls this with no
 * arguments. Tests inject a fake so the non-ok-response and
 * network-error-swallowing paths are assertable without a real task-store.
 */
export async function fetchReadyTasks(
  fetchImpl: FetchLike = fetch,
): Promise<Task[]> {
  try {
    const res = await fetchImpl(`${TASK_STORE_URL}/tasks?ready=true`, {
      headers: { Authorization: `Bearer ${DEV_TOKEN}` },
    });
    if (!res.ok) {
      log(`fetchReadyTasks: task-store returned ${res.status}`);
      return [];
    }
    const data = await res.json();
    return parseTasksResponse(data);
  } catch (err) {
    log(
      `fetchReadyTasks: failed to reach ${TASK_STORE_URL} (${err instanceof Error ? err.message : err}) — check SHIPWRIGHT_HITL_HOST`,
    );
    return [];
  }
}

/**
 * Builds the env passed to the spawned `claude` process: the caller's base
 * env (typically process.env) overlaid with the task-store connection and
 * repo/worktree dirs the dispatched command needs. Pure aside from reading
 * its argument, so it's testable without spawning a real process.
 */
export function buildClaudeSpawnEnv(
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return {
    ...baseEnv,
    SHIPWRIGHT_TASK_STORE_URL: TASK_STORE_URL,
    SHIPWRIGHT_TASK_STORE_TOKEN: DEV_AGENT_TOKEN,
    SHIPWRIGHT_REPO_DIR: REPOS_DIR,
    SHIPWRIGHT_WORKTREE_DIR: WORKTREES_DIR,
  };
}

/**
 * PHS-3.2 — runs one spawned dispatch under the shared state-based patch
 * outcome check (PHS-3.1). For patch PR dispatches, snapshots candidacy
 * before, runs `spawn` (resolving to claude's exit code), then recomputes it
 * on every exit — including a nonzero code or a throw, which still
 * propagates. An unchanged, unsettled PR is escalated via `escalate` (the
 * PR-level blocked mechanism) so the loop's next candidate query skips it
 * instead of re-dispatching. Best-effort: snapshot/escalation failures are
 * logged and never fail the dispatch. Non-patch dispatches pass through.
 */
export async function runWithPatchOutcomeCheck(opts: {
  phase: string | undefined;
  prId: string;
  recordId: string;
  spawn: () => Promise<number>;
  snapshot?: (candidateId: string) => Promise<PatchStateSnapshot | null>;
  escalate: (
    recordId: string,
    candidateId: string,
    reason: string,
    headSha: string,
  ) => Promise<void>;
}): Promise<number> {
  const { phase, prId, recordId, spawn, snapshot, escalate } = opts;
  if (phase !== "patch" || !snapshot) return spawn();

  const before = await snapshot(prId).catch(() => null);
  try {
    return await spawn();
  } finally {
    try {
      const after = before ? await snapshot(prId) : null;
      if (before && after) {
        const outcome = evaluatePatchOutcome(before, after);
        if (outcome.kind === "escalated") {
          log(`${prId}: ${outcome.reason} — escalating`);
          await escalate(recordId, prId, outcome.reason, outcome.headSha);
        }
      }
    } catch (err) {
      log(
        `patch outcome check failed for ${prId}: ${err instanceof Error ? err.message : err} — swallowing`,
      );
    }
  }
}

async function runLoop(): Promise<void> {
  log(`task loop started — polling ${TASK_STORE_URL}`);
  log(`admin UI: ${ADMIN_URL}/admin/dev-login`);
  log(`workspace: ${WORKSPACE}`);
  log(`repos:     ${REPOS_DIR}`);
  log(`worktrees: ${WORKTREES_DIR}`);
  log("press Ctrl-C to stop\n");

  const repoEntries = existsSync(REPOS_DIR) ? readdirSync(REPOS_DIR) : [];
  const hasRepos = repoEntries.length > 0;
  if (!hasRepos) {
    log(
      "⚠ workspace/repos/ is empty — review/patch candidates will be skipped (task-only mode)",
    );
  }

  // resolveWorkspacePath() (called inside buildReviewDeps/buildPatchDeps
  // below) reads WORKSPACE_PATH — set it, plus the task-store env vars the
  // agent-scoped client needs for claims, before building deps/client.
  process.env.WORKSPACE_PATH = WORKSPACE;
  process.env.SHIPWRIGHT_TASK_STORE_URL = TASK_STORE_URL;
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = DEV_AGENT_TOKEN;

  let reviewDeps: CheckReviewDeps | undefined;
  let patchDeps: CheckPatchDeps | undefined;

  if (hasRepos) {
    const allRepos = resolveAllRepos(WORKSPACE);
    // HITL has no agent config bundle to sync repo scope from — treat every
    // cloned repo as always-in-scope.
    reviewDeps = await buildReviewDeps({
      ghJson,
      getScopedRepos: () => allRepos,
      ...(HITL_AUTHORS.length > 0
        ? { isAuthorAllowed: (login: string) => HITL_AUTHORS.includes(login) }
        : {}),
    });
    patchDeps = await buildPatchDeps({
      ghJson,
      ghGraphql,
      getCurrentUser,
      getScopedRepos: () => allRepos,
    });
  }

  const client = createTaskStoreClient();

  while (true) {
    const tasks = await fetchReadyTasks();
    const taskCandidates: WorkTaskCandidate[] = tasks.map((t) => ({
      id: t.id,
      createdAt: t.createdAt ?? "",
      title: t.title,
    }));

    let prCandidates: WorkPrCandidate[] = [];
    if (hasRepos && reviewDeps && patchDeps) {
      try {
        const [reviewCands, patchCands] = await Promise.all([
          getReviewCandidates(reviewDeps),
          getPatchCandidates(patchDeps),
        ]);
        prCandidates = [...reviewCands, ...patchCands];
      } catch (err) {
        log(
          `PR candidate collection failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    const next = selectNextWorkItem(taskCandidates, prCandidates);

    if (!next) {
      log(`no ready work — retrying in ${POLL_INTERVAL_S}s`);
      await sleep(POLL_INTERVAL_S * 1000);
      continue;
    }

    let command: string;
    let label: string;
    let prRecord: { id: string; phase: string; repo: string } | undefined;

    if (next.type === "task") {
      let claimed: boolean;
      try {
        claimed = await client.claim(next.task.id);
      } catch (err) {
        log(
          `task ${next.task.id} claim failed: ${err instanceof Error ? err.message : err}`,
        );
        continue;
      }
      if (!claimed) {
        log(`task ${next.task.id} already claimed (409) — skipping`);
        continue;
      }
      const fullTask = tasks.find((t) => t.id === next.task.id);
      command = buildTaskCommand({ id: next.task.id, hitl: fullTask?.hitl });
      label = `${next.task.id} — ${next.task.title ?? ""}`;
    } else {
      const parsed = parseCandidateId(next.pr.id);
      if (!parsed) {
        log(`malformed PR candidate id: ${next.pr.id} — skipping`);
        continue;
      }
      if (!next.pr.phase) {
        log(`PR candidate ${next.pr.id} missing phase — skipping`);
        continue;
      }

      let claimResult: Awaited<ReturnType<typeof client.claimPr>>;
      try {
        claimResult = await client.claimPr({
          repo: parsed.repo,
          prNumber: parsed.prNumber,
          commitSha: next.pr.commitSha,
          phase: next.pr.phase,
        });
      } catch (err) {
        log(
          `PR ${next.pr.id} claim failed: ${err instanceof Error ? err.message : err}`,
        );
        continue;
      }
      if (!claimResult) {
        log(`PR ${next.pr.id} already claimed (409) — skipping`);
        continue;
      }

      prRecord = {
        id: claimResult.id,
        phase: next.pr.phase,
        repo: parsed.repo,
      };
      command = buildPrCommand(next.pr.id, next.pr.phase, claimResult);
      label = `${next.pr.id} — ${next.pr.title ?? ""}`;
    }

    console.log("");
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    log(`next: ${label}`);
    log(`type: ${next.type} → ${command}`);
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    console.log("");

    let exitCode: number | null = null;
    const spawnClaude = async (): Promise<number> => {
      const claude = Bun.spawn(
        [
          "claude",
          command,
          "--permission-mode",
          "auto",
          "--allowedTools",
          ...HITL_ALLOWED_TOOLS,
        ],
        {
          cwd: WORKSPACE,
          env: buildClaudeSpawnEnv(process.env),
          stdout: "inherit",
          stderr: "inherit",
          stdin: "inherit",
        },
      );
      await claude.exited;
      exitCode = claude.exitCode;
      return claude.exitCode ?? 0;
    };

    if (next.type === "pr" && prRecord) {
      const record = prRecord;
      await runWithPatchOutcomeCheck({
        phase: record.phase,
        prId: next.pr.id,
        recordId: record.id,
        spawn: spawnClaude,
        snapshot: patchDeps
          ? createPatchStateSnapshotter(patchDeps)
          : undefined,
        escalate: (recordId, _candidateId, reason, headSha) =>
          client.blockPr(recordId, record.repo, reason, headSha),
      });
    } else {
      await spawnClaude();
    }

    log(`claude exited (code ${exitCode}) — continuing loop`);
    console.log("");
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

if (import.meta.main) {
  installLogFileTee(CONFIG.logFilePath);
  log(`logging to ${CONFIG.logFilePath}`);

  const handles: ServiceHandle[] = [];

  const shutdown = () => {
    log("shutting down services...");
    killServices(handles);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await runPreflight();

    log("starting task-store and admin...");
    handles.push(...startServices());

    await Promise.all([
      waitForHealth(`http://localhost:${TASK_STORE_PORT}`, "task-store"),
      waitForHealth(`http://localhost:${ADMIN_PORT}`, "admin"),
    ]);

    const agentId = await ensureHitlAgent();
    if (agentId) {
      await seedAgentToken(agentId);
    } else {
      log("warning: no hitl agent — agent token will not be repo-scoped");
    }

    await runLoop();
  } catch (err) {
    console.error(`[hitl] fatal: ${err}`);
    killServices(handles);
    process.exit(1);
  }
}
