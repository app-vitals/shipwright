/**
 * admin/e2e/real/harness.ts
 *
 * Starts the REAL task store (task-store/src/main.ts) and the REAL Shipwright
 * admin (admin/src/main.ts, coding extension) from env vars against two
 * Postgres databases, with no outbound integrations:
 *   - K8s provisioning off (SHIPWRIGHT_K8S_PROVISIONING unset -> no-op)
 *   - no Google/Okta sign-in configured (sessions are minted, see cookies.ts)
 *   - no GitHub, Slack, push or chat-service config
 * Self-serve is controlled by SHIPWRIGHT_SELF_SERVE_ENABLED ("enabled" = on;
 * anything else, including unset, = off, as in production).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMIN_PORT,
  ADMIN_URL,
  ENCRYPTION_KEY,
  SESSION_SECRET,
  type SelfServe,
  TASK_STORE_ADMIN_TOKEN,
  TASK_STORE_PORT,
  TASK_STORE_URL,
  USERS,
} from "./config.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Env for the task-store process. */
export function taskStoreEnv(databaseUrl: string): Record<string, string> {
  return {
    PORT: String(TASK_STORE_PORT),
    DATABASE_URL_SHIPWRIGHT_TASK_STORE: databaseUrl,
    TASK_STORE_SEED_ADMIN_TOKEN: TASK_STORE_ADMIN_TOKEN,
  };
}

/** Env for the admin process. */
export function adminEnv(
  databaseUrl: string,
  selfServe: SelfServe,
): Record<string, string> {
  return {
    PORT: String(ADMIN_PORT),
    DATABASE_URL_SHIPWRIGHT_ADMIN: databaseUrl,
    SHIPWRIGHT_SESSION_SECRET: SESSION_SECRET,
    SHIPWRIGHT_ENCRYPTION_KEY: ENCRYPTION_KEY,
    SHIPWRIGHT_ADMIN_APP_BASE_URL: ADMIN_URL,
    SHIPWRIGHT_ADMIN_ALLOWED_EMAILS: USERS.admin.email,
    SHIPWRIGHT_TASK_STORE_URL: TASK_STORE_URL,
    SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: TASK_STORE_ADMIN_TOKEN,
    // The specs' `context.request` calls carry neither Sec-Fetch-Site nor
    // Origin, which the default (enforce) refuses with 403 and would satisfy
    // the role-check specs that expect 403.
    SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK: "log",
    SHIPWRIGHT_SELF_SERVE_ENABLED: selfServe === "enabled" ? "enabled" : "",
  };
}

async function waitForHealth(url: string, maxWaitMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${url} did not become healthy within ${maxWaitMs}ms`);
}

function spawnApp(
  label: string,
  script: string,
  env: Record<string, string>,
): ChildProcess {
  const proc = spawn("bun", ["run", script], {
    env: { ...process.env, ...env },
    cwd: repoRoot,
    stdio: "pipe",
  });
  proc.stdout?.on("data", (d: Buffer) => {
    if (process.env.E2E_REAL_VERBOSE) console.log("[%s]", label, `${d}`.trim());
  });
  proc.stderr?.on("data", (d: Buffer) => {
    if (`${d}`.trim()) console.error("[%s]", label, `${d}`.trim());
  });
  return proc;
}

/**
 * Playwright loads specs and config under Node, which cannot import the
 * TypeScript shipped inside node_modules, so the seed (which uses the Prisma
 * clients) runs as its own Bun process.
 */
async function runSeed(opts: {
  adminDatabaseUrl: string;
  taskStoreDatabaseUrl: string;
}): Promise<void> {
  const proc = spawn(
    "bun",
    ["run", resolve(repoRoot, "admin/e2e/real/seed-cli.ts")],
    {
      env: {
        ...process.env,
        E2E_REAL_DATABASE_URL_ADMIN: opts.adminDatabaseUrl,
        E2E_REAL_DATABASE_URL_TASK_STORE: opts.taskStoreDatabaseUrl,
      },
      cwd: repoRoot,
      stdio: "inherit",
    },
  );
  const code = await new Promise<number | null>((done) =>
    proc.on("exit", done),
  );
  if (code !== 0) throw new Error(`seed-cli exited with code ${code}`);
}

export interface RealStack {
  stop(): void;
}

/**
 * Starts the task store, then the admin. Both databases must already be
 * migrated (CI and `task e2e:admin:real` run the migrations first); `seed`
 * runs before either app boots so the admin starts against the seeded data.
 * Each app also re-runs its own idempotent migrations on boot.
 */
export async function startRealStack(opts: {
  adminDatabaseUrl: string;
  taskStoreDatabaseUrl: string;
  selfServe: SelfServe;
  /** Seed the databases first (runs e2e/real/seed-cli.ts under Bun). */
  seed?: boolean;
}): Promise<RealStack> {
  const procs: ChildProcess[] = [];
  const stop = () => {
    for (const p of procs) p.kill("SIGTERM");
  };
  try {
    if (opts.seed) await runSeed(opts);
    procs.push(
      spawnApp(
        "task-store",
        resolve(repoRoot, "task-store/src/main.ts"),
        taskStoreEnv(opts.taskStoreDatabaseUrl),
      ),
    );
    await waitForHealth(`${TASK_STORE_URL}/health`, 60_000);
    procs.push(
      spawnApp(
        "admin",
        resolve(repoRoot, "admin/src/main.ts"),
        adminEnv(opts.adminDatabaseUrl, opts.selfServe),
      ),
    );
    await waitForHealth(`${ADMIN_URL}/health`, 60_000);
  } catch (err) {
    stop();
    throw err;
  }
  return { stop };
}
