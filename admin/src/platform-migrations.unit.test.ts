/**
 * admin/src/platform-migrations.unit.test.ts
 *
 * AGR-4.2: the admin's Prisma schema and its single migration history come
 * from @app-vitals/agent-admin. Pins that history against the one Shipwright
 * shipped before the swap: every pre-swap migration is present byte-for-byte
 * (sha256 of migration.sql), and every other migration the package ships is
 * an addition that must pass the additive-only SQL check. Additions are
 * derived (shipped minus PRE_SWAP), so a platform release that adds a safe
 * migration needs no edit here, while one that edits an applied migration,
 * drops one, or ships destructive SQL fails.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const PACKAGE_DIR = dirname(
  Bun.resolveSync("@app-vitals/agent-admin/package.json", import.meta.dir),
);
const MIGRATIONS_DIR = join(PACKAGE_DIR, "prisma", "migrations");

/** Shipwright's migration history before AGR-4.2: name, sha256 prefix. */
const PRE_SWAP: ReadonlyArray<readonly [string, string]> = [
  ["20260608000000_init", "sha256:9d655d7b1e3fc57d"],
  ["20260616000000_agent_members", "sha256:1013d7ab736d23ed"],
  ["20260624000000_add_agent_self_hosted", "sha256:73709d4a229fd2b3"],
  ["20260624120000_add_agent_repos", "sha256:1c86234ead017a96"],
  ["20260625000000_add_agent_cron_run", "sha256:a0f113f0ec193ff2"],
  ["20260626000000_add_cron_run_token_fields", "sha256:632205d8c75dcc8c"],
  [
    "20260627000000_add_agent_chat_token_usage_daily",
    "sha256:4a0a56b7cef1d972",
  ],
  ["20260627010000_add_agent_chat_token_usage_fk", "sha256:e678bd855d9f4abe"],
  ["20260701000000_add_chat_threads_messages", "sha256:eca715440f4dbe9a"],
  ["20260701010000_drop_chat_threads_messages", "sha256:b99b85e1a33a5cfc"],
  ["20260701020000_add_cron_run_model_breakdown", "sha256:803ccceb0467de73"],
  ["20260701020000_chat_token_by_model", "sha256:f9d5724c1f38d144"],
  ["20260701030000_add_secret_flag_to_agent_env", "sha256:838506de2137eb2e"],
  ["20260701030000_drop_cron_run_legacy_columns", "sha256:dc788b02dae67d82"],
  [
    "20260706000000_consolidate_cron_run_token_accounting",
    "sha256:b05a9981ea7cc4dd",
  ],
  ["20260709000000_add_phase_to_agent_cron_run", "sha256:b8b4a9c37dcc21fa"],
  [
    "20260717000000_add_item_tracking_to_agent_cron_run",
    "sha256:aeb0b04ccd8d0935",
  ],
  ["20260717010000_add_agent_work_queue_snapshot", "sha256:609d097b18860763"],
  ["20260718000000_add_cron_phase_columns", "sha256:d42aaa9e2a09a726"],
  [
    "20260718100000_drop_agent_cron_run_phase_column",
    "sha256:a5bfce33478413da",
  ],
  ["20260724000000_add_agent_type_name", "sha256:e92c26fc031bc8ab"],
  ["20260725232433_add_agent_author_allowlist", "sha256:9271385b8d4924ea"],
  [
    "20260727120000_add_not_null_to_agent_author_allowlist",
    "sha256:5f2781537d96173c",
  ],
  [
    "20260731000000_add_session_id_to_agent_cron_run",
    "sha256:a429565dd29a30bc",
  ],
  [
    "20260821000000_add_agent_restrict_slack_to_members",
    "sha256:93d68204f126533d",
  ],
  [
    "20260901000000_add_push_subscription_and_chat_thread_watch",
    "sha256:e3ca8e0b9e54f10d",
  ],
  [
    "20260903000000_add_agent_patch_author_allowlist",
    "sha256:7f23327a47eadf86",
  ],
  [
    "20260903120000_add_agent_review_author_allowlist",
    "sha256:3ca2805e41104d9b",
  ],
  ["20260903150000_drop_agent_author_allowlist", "sha256:db9b1fa64869dd3d"],
  [
    "20260905000000_add_started_at_index_to_agent_cron_run",
    "sha256:f73fe41d9011d68a",
  ],
  [
    "20260906000000_add_session_follow_notification_prefs_alert_state",
    "sha256:3b2c46fc8fad1e34",
  ],
  ["20260911000000_backfill_auto_follow_since", "sha256:9d9ed83f6faa1bd6"],
  [
    "20260923115814_add_last_heartbeat_at_to_agent_cron_run",
    "sha256:d2df799289dde405",
  ],
  [
    "20260924120000_add_trial_expiry_fields_to_agent",
    "sha256:184e21f1c81cd9e7",
  ],
  ["20260929000000_add_agent_phase_methodology", "sha256:c56d10bc3745830e"],
  ["20260929120000_add_agent_policy_fields", "sha256:9808db9552413ea3"],
  [
    "20261005000000_add_agent_github_installations_snapshot",
    "sha256:b0dc111f5b79aa9d",
  ],
  ["20261008000000_add_cron_run_telemetry", "sha256:549540777de6e308"],
  ["20261008010000_add_account_models", "sha256:4551215876d42de6"],
  ["20261008020000_add_cron_lockdown_disabled_at", "sha256:89eb9da6355042c4"],
  ["20261009000000_chat_token_usage_bigint", "sha256:7c17352439caf172"],
  ["20261010000000_add_cron_run_command_variant", "sha256:4a0aa96cc4e2fedd"],
  ["20261019000000_add_agent_anthropic_identity", "sha256:f40c0ce269d823e1"],
];

/**
 * Short sha256 of a migration's SQL, prefixed "sha256:" so a bare hex value
 * next to a migration name containing "token" does not read as an API key to
 * secret scanners.
 */
function hashOf(name: string): string {
  const hex = createHash("sha256")
    .update(readFileSync(join(MIGRATIONS_DIR, name, "migration.sql")))
    .digest("hex")
    .slice(0, 16);
  return `sha256:${hex}`;
}

/**
 * Reviewed destructive platform migrations exempt from the additive check.
 * 20261030000000 is the AGR-6.3 REMOVE step of the typeName -> specialty
 * rename (backfill, SET NOT NULL, DROP COLUMN "typeName"); the dev-task and
 * coding code no longer read typeName (AXG-1.1), so dropping it is safe.
 * 20261030100000 (PCD-3.4) is default-only: ALTER COLUMN "specialty" SET
 * DEFAULT 'specialist', no row rewrites. POST /admin/agents, the admin UI and
 * self-serve all require/force specialty, and seed-dev-agent sets it
 * explicitly, so no create path relies on the column default.
 * 20261116000000 (LKP-1.2, app-vitals/agent#241) swaps GitHubEnterpriseApp's
 * primary key from role to a surrogate id, allowing rows per-account (DROP
 * pkey, id backfill 'ghe_' || role, SET NOT NULL, FK on accountId); existing
 * rows keep deterministic ids, no data loss.
 * 20261129000000 (app-vitals/agent#342) drops AgentCronRunTranscript and the
 * AgentTranscriptRead audit table with the cron-run transcript API; deleting
 * the stored transcripts was approved, and agents keep their local transcripts.
 * 20261130000000 (ACM-5.1, app-vitals/agent#369) drops the per-user email key
 * columns (AgentMember.email, ChatThreadWatch.userEmail,
 * PushSubscription.userEmail, UserNotificationPrefs.userEmail) and re-keys
 * those tables on memberId. Safe: no shipwright production code reads or
 * writes them (members resolve through the AccountMember id; ACM-9.x); only
 * test fixtures and the e2e seed did, and those are now version-tolerant.
 * 20261201000000 (admin-user-timezone-1.1) renames UserNotificationPrefs to
 * UserPrefs (ALTER TABLE ... RENAME, no data copy, no rows lost). Shipwright
 * reads the table through the platform service and the session-alert sweeper,
 * which admin-user-timezone-3.1 updates to the new name.
 * 20261203000000 (account-consistency-3.1, app-vitals/agent#446) adds a
 * nullable accountId plus unique indexes to SessionFollow and
 * SessionAlertState, backfills it from AccountMember (UPDATE ... FROM, only
 * rows where accountId IS NULL) and logs the remaining NULL count. Removes
 * nothing; old shipwright code reads only the existing key.
 * 20261210000000 (SFR-2.1, app-vitals/agent#681) drops session follow: the
 * SessionFollow and SessionAlertState tables and the UserPrefs
 * autoFollowSessions (default true), reminderHourLocal and autoFollowSince
 * columns. The data loss is intentional: session follow was removed, and
 * shipwright stopped reading those tables in an earlier deployed release
 * (SFR-1.x).
 * 20261208000000 (app-vitals/agent#618) makes Agent.accountId NOT NULL. It
 * first aborts with an exception if any Agent row has a NULL accountId, so it
 * changes or removes no data; shipwright creates every agent under an account.
 * 20261208000100, 20261208000200 and 20261208000300 (account-consistency-6.3,
 * app-vitals/agent#617) do the same for AgentTemplate, SlackConfigToken and
 * GitHubEnterpriseApp: each aborts on any NULL accountId row, drops the
 * deployment-wide partial unique indexes (shipwright has no deployment-wide
 * template, Slack token or GitHub App), then sets accountId NOT NULL.
 * 20261210000000 (SFR-2.1, app-vitals/agent#681) drops the SessionFollow and
 * SessionAlertState tables. Safe: session follow and session alerts moved out
 * of the platform and no shipwright code reads or writes either table. The
 * retired UserPrefs follow columns are kept by the platform for one release.
 */
const REVIEWED_REMOVALS = new Set([
  "20261030000000_drop_agent_type_name",
  "20261030100000_set_agent_specialty_default_specialist",
  "20261116000000_github_enterprise_app_account_id",
  "20261129000000_drop_cron_run_transcripts",
  "20261130000000_drop_email_key_columns",
  "20261201000000_rename_user_notification_prefs_to_user_prefs",
  "20261203000000_add_account_id_to_session_follow_and_alert_state",
  "20261208000000_agent_account_required",
  "20261208000100_require_agent_template_account",
  "20261208000200_require_slack_config_token_account",
  "20261208000300_require_github_enterprise_app_account",
  "20261210000000_drop_session_follow",
]);

const shipped = readdirSync(MIGRATIONS_DIR)
  .filter((name) => statSync(join(MIGRATIONS_DIR, name)).isDirectory())
  .sort();

const preSwapNames = new Set(PRE_SWAP.map(([name]) => name));
const additions = shipped.filter((name) => !preSwapNames.has(name));

/**
 * Splits migration SQL into statements and returns a violation message for
 * each one that is not additive: only CREATE TABLE / CREATE [UNIQUE] INDEX /
 * ALTER TABLE ADD COLUMN, no DROP/DELETE/UPDATE/TRUNCATE/RENAME, and no NOT
 * NULL column without a DEFAULT on an existing table.
 *
 * One narrow exception: an unconditional backfill of a column this same
 * migration adds (`UPDATE "T" SET "new" = "other"`), as 20261029000000 does
 * for the typeName -> specialty rename. It writes only the new, still-empty
 * column, so no applied data is lost. Any other UPDATE still fails.
 *
 * A second narrow exception: Prisma emits a new table's foreign key as a
 * separate `ALTER TABLE "T" ADD CONSTRAINT ... FOREIGN KEY`. That is accepted
 * only when `T` is created by a CREATE TABLE in the same migration (no
 * existing rows or constraints are touched). Referential actions
 * (`ON DELETE`/`ON UPDATE`) are stripped before the destructive-keyword
 * check, so `ON DELETE CASCADE` is not mistaken for a DELETE statement.
 *
 * A third narrow exception: a foreign key on an existing table is accepted
 * only when its column is a nullable column this same migration adds and it
 * references a table this migration creates (e.g. Agent.imageId ->
 * AccountImage). Existing rows are untouched: the column starts NULL and the
 * referenced table starts empty.
 */
function additiveViolations(sql: string): string[] {
  const statements = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const addedColumns = new Set(
    [...statements.join(";").matchAll(/ADD COLUMN "(\w+)"/g)].map((m) => m[1]),
  );
  const nullableAddedColumns = new Set(
    statements.flatMap((s) => {
      const m = s.match(/^ALTER TABLE "(\w+)" ADD COLUMN "(\w+)"(.*)$/s);
      return m && !/NOT NULL/.test(m[3] as string) ? [`${m[1]}.${m[2]}`] : [];
    }),
  );
  const createdTables = new Set(
    statements.flatMap((s) => {
      const m = s.match(/^CREATE TABLE "(\w+)"/);
      return m ? [m[1]] : [];
    }),
  );
  const violations: string[] = [];
  for (const statement of statements) {
    const backfill = statement.match(/^UPDATE "\w+" SET "(\w+)" = "\w+"$/);
    if (backfill && addedColumns.has(backfill[1] as string)) continue;
    const foreignKey = statement.match(
      /^ALTER TABLE "(\w+)" ADD CONSTRAINT "\w+" FOREIGN KEY \("(\w+)"\) REFERENCES "(\w+)"/,
    );
    const newTableForeignKey =
      foreignKey &&
      (createdTables.has(foreignKey[1] as string) ||
        (nullableAddedColumns.has(`${foreignKey[1]}.${foreignKey[2]}`) &&
          createdTables.has(foreignKey[3] as string)));
    if (
      !newTableForeignKey &&
      !/^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE "\w+" ADD COLUMN)/.test(
        statement,
      )
    ) {
      violations.push(`unexpected statement: ${statement}`);
    }
    const withoutReferentialActions = statement.replace(
      /\bON (DELETE|UPDATE) (CASCADE|RESTRICT|NO ACTION|SET NULL|SET DEFAULT)/gi,
      "",
    );
    if (
      /\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i.test(
        withoutReferentialActions,
      )
    ) {
      violations.push(`destructive statement: ${statement}`);
    }
    if (statement.startsWith("ALTER TABLE")) {
      for (const column of statement.split(/,\s*ADD COLUMN/)) {
        if (/NOT NULL/.test(column) && !/DEFAULT/.test(column)) {
          violations.push(`NOT NULL without DEFAULT: ${column}`);
        }
      }
    }
  }
  return violations;
}

describe("admin migration history (AGR-4.2)", () => {
  it("ships every pre-swap migration plus sorted, unique additions", () => {
    for (const name of preSwapNames) {
      expect(shipped, name).toContain(name);
    }
    expect(new Set(shipped).size).toBe(shipped.length);
    expect(shipped).toEqual([...shipped].sort());
    expect(additions.length + preSwapNames.size).toBe(shipped.length);
  });

  it("leaves every pre-swap migration byte-for-byte unchanged", () => {
    for (const [name, sha] of PRE_SWAP) {
      expect(hashOf(name), name).toBe(sha);
    }
  });

  it("platform additions are additive: no DROP/RENAME, no data change, no NOT NULL column on an existing table", () => {
    for (const name of additions) {
      if (REVIEWED_REMOVALS.has(name)) continue;
      const sql = readFileSync(
        join(MIGRATIONS_DIR, name, "migration.sql"),
        "utf8",
      );
      expect(additiveViolations(sql), name).toEqual([]);
    }
  });

  it("additive check rejects destructive and unsafe migrations", () => {
    const bad = [
      'DROP TABLE "Agent";',
      'ALTER TABLE "Agent" DROP COLUMN "name";',
      'ALTER TABLE "Agent" RENAME COLUMN "a" TO "b";',
      'UPDATE "Agent" SET "name" = \'x\';',
      'DELETE FROM "Agent";',
      'TRUNCATE TABLE "Agent";',
      'ALTER TABLE "Agent" ADD COLUMN "x" TEXT NOT NULL;',
    ];
    for (const sql of bad) {
      expect(additiveViolations(sql), sql).not.toEqual([]);
    }
    // A backfill is only exempt for a column the same migration adds.
    expect(
      additiveViolations('UPDATE "Agent" SET "specialty" = "typeName";'),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        'ALTER TABLE "Agent" ADD COLUMN "specialty" TEXT;\nUPDATE "Agent" SET "specialty" = "typeName";',
      ),
    ).toEqual([]);
    expect(
      additiveViolations(
        'ALTER TABLE "Agent" ADD COLUMN "specialty" TEXT;\nUPDATE "Agent" SET "name" = "typeName";',
      ),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        'ALTER TABLE "Agent" ADD COLUMN "x" TEXT NOT NULL DEFAULT \'\';\nCREATE INDEX "i" ON "Agent"("x");',
      ),
    ).toEqual([]);
  });

  it("accepts a foreign key on a table created in the same migration", () => {
    const sql = `-- CreateTable
CREATE TABLE "AgentMarketplace" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    CONSTRAINT "AgentMarketplace_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentMarketplace_agentId_key" ON "AgentMarketplace"("agentId");

-- AddForeignKey
ALTER TABLE "AgentMarketplace" ADD CONSTRAINT "AgentMarketplace_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;`;
    expect(additiveViolations(sql)).toEqual([]);
  });

  it("accepts a foreign key from a newly added nullable column to a table created in the same migration", () => {
    const sql = `ALTER TABLE "Agent" ADD COLUMN "imageId" TEXT;
CREATE TABLE "AccountImage" ("id" TEXT NOT NULL);
ALTER TABLE "Agent" ADD CONSTRAINT "Agent_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "AccountImage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;`;
    expect(additiveViolations(sql)).toEqual([]);
    // Referenced table pre-exists: still rejected.
    expect(
      additiveViolations(
        `ALTER TABLE "Agent" ADD COLUMN "imageId" TEXT;
ALTER TABLE "Agent" ADD CONSTRAINT "Agent_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;`,
      ),
    ).not.toEqual([]);
    // Column is not added by this migration: still rejected.
    expect(
      additiveViolations(
        `CREATE TABLE "AccountImage" ("id" TEXT NOT NULL);
ALTER TABLE "Agent" ADD CONSTRAINT "Agent_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "AccountImage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;`,
      ),
    ).not.toEqual([]);
    // Added column is NOT NULL (no default): rejected by the NOT NULL check.
    expect(
      additiveViolations(
        `ALTER TABLE "Agent" ADD COLUMN "imageId" TEXT NOT NULL;
CREATE TABLE "AccountImage" ("id" TEXT NOT NULL);
ALTER TABLE "Agent" ADD CONSTRAINT "Agent_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "AccountImage"("id");`,
      ),
    ).not.toEqual([]);
  });

  it("still rejects constraints and destructive SQL around the foreign-key exception", () => {
    const fk =
      'ADD CONSTRAINT "A_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE';
    // A foreign key on a table the migration did not create.
    expect(additiveViolations(`ALTER TABLE "Agent" ${fk};`)).not.toEqual([]);
    expect(
      additiveViolations(
        `CREATE TABLE "Other" ("id" TEXT NOT NULL);\nALTER TABLE "Agent" ${fk};`,
      ),
    ).not.toEqual([]);
    // Any other constraint on a new table is still unexpected.
    expect(
      additiveViolations(
        'CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ADD CONSTRAINT "c" CHECK ("id" <> \'\');',
      ),
    ).not.toEqual([]);
    // Stripping referential actions must not hide real destructive SQL.
    expect(
      additiveViolations(
        `CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ${fk};\nDROP TABLE "Agent";`,
      ),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        `CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ${fk};\nDELETE FROM "Agent";`,
      ),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        `CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ${fk};\nUPDATE "Agent" SET "name" = 'x';`,
      ),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        `CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ${fk};\nTRUNCATE TABLE "Agent";`,
      ),
    ).not.toEqual([]);
    expect(
      additiveViolations(
        `CREATE TABLE "New" ("id" TEXT NOT NULL);\nALTER TABLE "New" ${fk};\nALTER TABLE "Agent" RENAME TO "A2";`,
      ),
    ).not.toEqual([]);
  });
});
