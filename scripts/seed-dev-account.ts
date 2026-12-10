/**
 * scripts/seed-dev-account.ts
 * Local-dev only — make an active `default` account exist in the admin
 * database so a local agent can be assigned to it.
 *
 * Why this exists: since account-consistency-7.1 the task store gives an agent
 * token whose agent has no account no access at all (writes are 403, reads
 * match no rows) instead of falling back to the `default` account. A fresh
 * local admin database has no Account rows, and the admin API cannot create
 * one with a chosen id, so the upsert goes straight to the `Account` table.
 * The id is `default` so rows the local task store stamped before that change
 * stay visible to the agent. Mirrors the preview stack's seed
 * (scripts/preview-env.ts#buildSeedAccountSql).
 *
 * Invoked by scripts/hitl.ts (`task hitl`) as a preflight step after the admin
 * migration. It never runs in a deployed stack.
 *
 *   bun run scripts/seed-dev-account.ts --db-url <adminDatabaseUrl>
 */

import { parseFlags } from "@app-vitals/agent-lib/cli-flags";

/** The account local dev agents are assigned to. */
export const DEV_ACCOUNT_ID = "default";

/** Agent quota of the seeded account; an existing higher quota is kept. */
export const DEV_ACCOUNT_MAX_AGENTS = 10;

/** Minimal slice of the admin database this seeder needs. */
export interface AccountStore {
  /** Insert the account active, or make an existing row active. */
  upsertActive(row: { id: string; maxAgents: number }): Promise<void>;
}

/** Idempotently make the dev account exist and be active. */
export async function seedDevAccount(store: AccountStore): Promise<void> {
  await store.upsertActive({
    id: DEV_ACCOUNT_ID,
    maxAgents: DEV_ACCOUNT_MAX_AGENTS,
  });
}

/** AccountStore over a Postgres URL using Bun's built-in SQL client. */
export function createAccountStore(
  databaseUrl: string,
): AccountStore & { close(): Promise<void> } {
  const sql = new Bun.SQL(databaseUrl);
  return {
    async upsertActive({ id, maxAgents }) {
      await sql`INSERT INTO "Account" ("id", "name", "status", "maxAgents", "updatedAt")
        VALUES (${id}, ${id}, 'active', ${maxAgents}, now())
        ON CONFLICT ("id") DO UPDATE SET "status" = 'active',
          "maxAgents" = GREATEST("Account"."maxAgents", ${maxAgents}),
          "updatedAt" = now()`;
    },
    close: () => sql.close(),
  };
}

// ─── CLI entrypoint ───────────────────────────────────────────────────────────

if (import.meta.main) {
  const flags = parseFlags(process.argv.slice(2), ["--db-url"] as const);
  const databaseUrl =
    flags["--db-url"] ?? process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;

  if (!databaseUrl) {
    console.error(
      "[seed-dev-account] No database URL — pass --db-url <url> or set DATABASE_URL_SHIPWRIGHT_ADMIN.",
    );
    process.exit(1);
  }

  const store = createAccountStore(databaseUrl);
  try {
    await seedDevAccount(store);
    console.log(
      `[seed-dev-account] account "${DEV_ACCOUNT_ID}" is active (idempotent upsert).`,
    );
  } catch (err) {
    console.error(
      `[seed-dev-account] failed to seed account: ${(err as Error).message}`,
    );
    process.exitCode = 1;
  } finally {
    await store.close();
  }
}
