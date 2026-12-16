/**
 * task-store/src/move-task-data.ts
 *
 * multi-account-3.3: admin CLI that moves every account-scoped task-store
 * record for the repos in a mapping file to another account. Ships in the
 * task-store image; the runbook (order with the admin move, pausing
 * scheduled jobs, recovery) is docs/task-data-move.md.
 *
 *   bun task-store/src/move-task-data.ts --mapping FILE                   # preview (default)
 *   bun task-store/src/move-task-data.ts --mapping FILE --apply --receipt OUT
 *   bun task-store/src/move-task-data.ts --reverse RECEIPT                # preview the reverse
 *   bun task-store/src/move-task-data.ts --reverse RECEIPT --apply
 *
 * Reads DATABASE_URL_SHIPWRIGHT_TASK_STORE. Exit codes: 0 ok, 1 refused
 * (nothing written), 2 usage or input error.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  applyMove,
  applyReverse,
  countRows,
  formatCounts,
  formatCronSelections,
  MoveInputError,
  type MovePlan,
  MoveRefusedError,
  parseMapping,
  parseReceipt,
  planMove,
  planReverse,
} from "./task-data-move.ts";

export const USAGE = `Move task-store data for repos between accounts.

Usage:
  move-task-data --mapping FILE                       preview (default, writes nothing)
  move-task-data --mapping FILE --apply --receipt OUT apply in one transaction; OUT must not exist
  move-task-data --reverse RECEIPT                    preview putting back what RECEIPT moved
  move-task-data --reverse RECEIPT --apply            put it back

Mapping file (keep it outside the repo):
  { "repos": [ { "repo": "example-org/example-app", "toAccountId": "example-account" } ] }

Reads DATABASE_URL_SHIPWRIGHT_TASK_STORE. See docs/task-data-move.md.
Exit codes: 0 ok, 1 refused (nothing written), 2 usage or input error.`;

export interface CliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_TASK_STORE. */
  db?: PrismaClient;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

class UsageError extends Error {}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new MoveInputError(
      `cannot read JSON from ${path}: ${(err as Error).message}`,
    );
  }
}

function report(out: (s: string) => void, title: string, plan: MovePlan) {
  out(title);
  out(formatCounts(plan.counts));
  for (const line of formatCronSelections(plan.cronSelections)) out(line);
  if (plan.skippedCronSelections.length > 0) {
    out(
      `  skipped ${plan.skippedCronSelections.length} system cron selection(s) edited since the move`,
    );
  }
  if (plan.skipped.length > 0) {
    out(
      `  skipped ${plan.skipped.length} receipt row(s) no longer in the account they were moved to`,
    );
  }
}

export async function runMoveTaskDataCli(
  argv: string[],
  deps: CliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        mapping: { type: "string" },
        reverse: { type: "string" },
        receipt: { type: "string" },
        apply: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      out(USAGE);
      return 0;
    }
    if ((values.mapping === undefined) === (values.reverse === undefined)) {
      throw new UsageError("give exactly one of --mapping or --reverse");
    }
    if (values.mapping !== undefined && values.apply) {
      if (values.receipt === undefined) {
        throw new UsageError("--apply with --mapping needs --receipt OUT");
      }
      if (existsSync(values.receipt)) {
        throw new UsageError(
          `receipt ${values.receipt} already exists; never overwrite a receipt, pick a new path`,
        );
      }
    }
    if (values.reverse !== undefined && values.receipt !== undefined) {
      throw new UsageError("--receipt is only for --mapping --apply");
    }

    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE;
      if (!url) {
        throw new UsageError("DATABASE_URL_SHIPWRIGHT_TASK_STORE is not set");
      }
      db = createPrismaClient(url);
    }

    if (values.mapping !== undefined) {
      const mapping = parseMapping(readJson(values.mapping));
      if (!values.apply) {
        const plan = await planMove(db, mapping);
        report(
          out,
          "PREVIEW (nothing written; add --apply --receipt OUT to move):",
          plan,
        );
        return 0;
      }
      const receiptPath = values.receipt as string;
      const receipt = await applyMove(db, mapping, {
        // Written before commit so a committed move always has its receipt.
        beforeCommit: (r) =>
          writeFileSync(receiptPath, `${JSON.stringify(r, null, 2)}\n`, {
            flag: "wx",
          }),
      });
      report(out, `APPLIED. Receipt: ${receiptPath}`, {
        rows: receipt.rows,
        counts: countRows(receipt.rows),
        skipped: [],
        cronSelections: receipt.cronSelections ?? [],
        skippedCronSelections: [],
      });
      return 0;
    }

    const receipt = parseReceipt(readJson(values.reverse as string));
    if (!values.apply) {
      const plan = await planReverse(db, receipt);
      report(
        out,
        "REVERSE PREVIEW (nothing written; add --apply to move back):",
        plan,
      );
      return 0;
    }
    const plan = await applyReverse(db, receipt);
    report(out, "REVERSED:", plan);
    return 0;
  } catch (e) {
    if (e instanceof MoveRefusedError) {
      err("REFUSED (nothing written):");
      for (const r of e.reasons) err(`  - ${r}`);
      return 1;
    }
    if (e instanceof UsageError || e instanceof MoveInputError) {
      err(`error: ${e.message}`);
      err("run with --help for usage");
      return 2;
    }
    if (e instanceof TypeError && "code" in e) {
      // parseArgs: unknown or malformed option.
      err(`error: ${e.message}`);
      return 2;
    }
    throw e;
  } finally {
    if (ownsDb && db !== undefined) await db.$disconnect();
  }
}

if (import.meta.main) {
  runMoveTaskDataCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(
        "[move-task-data] failed; the transaction rolls back on any error before commit:",
        e,
      );
      process.exit(3);
    },
  );
}
