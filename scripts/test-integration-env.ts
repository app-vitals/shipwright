/**
 * `bun run test:integration:env` — run the integration tests against the
 * Postgres server in $DATABASE_URL (an empty scratch database on a server
 * where databases can be created).
 *
 * Creates `<name>_admin_<id>` and `<name>_ts_<id>` (random per-run id, so
 * concurrent runs can share one server), runs the Prisma migrations, sets the
 * variables the integration tests read (see .github/workflows/ci.yml), runs
 * `bun test` over the *.integration.test.ts files (extra CLI arguments, such
 * as coverage flags or more test paths, are passed through to `bun test`), then drops only what it created
 * on success, failure and SIGTERM/SIGINT. Uses Bun SQL, not psql. Never prints
 * a connection string: driver and child output is not forwarded verbatim for
 * the database steps.
 */
import { SQL } from "bun";
import {
  buildIntegrationEnv,
  buildTestCommand,
  type IntegrationEnv,
  quoteIdent,
} from "./test-integration-env-lib";

const root = new URL("..", import.meta.url).pathname;

async function adminStatement(
  url: string,
  statement: string,
): Promise<boolean> {
  let sql: SQL | undefined;
  try {
    sql = new SQL(url);
    await sql.unsafe(statement);
    return true;
  } catch {
    return false;
  } finally {
    await sql?.close().catch(() => {});
  }
}

async function run(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  onSpawn: (p: ReturnType<typeof Bun.spawn>) => void,
): Promise<number> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  onSpawn(proc);
  return await proc.exited;
}

async function main(): Promise<number> {
  let plan: IntegrationEnv;
  try {
    plan = buildIntegrationEnv(process.env.DATABASE_URL);
  } catch (e) {
    console.error(`test:integration:env: ${(e as Error).message}`);
    return 1;
  }
  const serverUrl = process.env.DATABASE_URL?.trim() as string;
  const created: string[] = [];
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let signalled: NodeJS.Signals | undefined;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const db of created) {
      const ok = await adminStatement(
        serverUrl,
        `DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`,
      );
      if (!ok) console.error(`test:integration:env: could not drop ${db}`);
    }
  };

  const onSignal = (sig: NodeJS.Signals) => {
    signalled = sig;
    child?.kill(sig);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let code = 1;
  try {
    for (const db of [plan.adminDb, plan.taskStoreDb]) {
      if (signalled) break;
      // Plain CREATE: a pre-existing database is never ours to drop, so fail instead.
      if (
        !(await adminStatement(serverUrl, `CREATE DATABASE ${quoteIdent(db)}`))
      ) {
        console.error(
          `test:integration:env: could not create ${db} (already exists, or no CREATEDB)`,
        );
        return 1;
      }
      created.push(db);
    }
    const steps: Array<[string[], string, Record<string, string>]> = [
      [
        ["bun", "run", "--filter", "@shipwright/admin", "db:migrate"],
        root,
        { DATABASE_URL_SHIPWRIGHT_ADMIN: plan.migrate.admin },
      ],
      [
        ["bun", "run", "--filter", "@shipwright/task-store", "db:migrate"],
        root,
        { DATABASE_URL_SHIPWRIGHT_TASK_STORE: plan.migrate.taskStore },
      ],
      [buildTestCommand(process.argv.slice(2)), root, plan.testEnv],
    ];
    for (const [cmd, cwd, env] of steps) {
      if (signalled) break;
      code = await run(cmd, cwd, env, (p) => {
        child = p;
      });
      if (code !== 0) break;
    }
    if (signalled) return signalled === "SIGTERM" ? 143 : 130;
    return code;
  } finally {
    await cleanup();
  }
}

if (import.meta.main) process.exit(await main());
