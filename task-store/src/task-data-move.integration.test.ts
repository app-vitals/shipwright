/**
 * task-store/src/task-data-move.integration.test.ts
 *
 * multi-account-3.3: the admin tool that moves every account-scoped task-store
 * record for a set of repos to another account. Runs against a real Postgres
 * (the migrated test DB) and covers preview, apply, rerun, reverse, every
 * refusal and an unhandled account-scoped table. All names are made up.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMoveTaskDataCli } from "./move-task-data.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  applyMove,
  applyReverse,
  type MappingEntry,
  type MoveReceipt,
  MoveRefusedError,
  parseMapping,
  parseReceipt,
  planMove,
  planReverse,
} from "./task-data-move.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SOURCE = "default";
const TARGET = "acct-example-target";
const OTHER = "acct-example-other";
const MOVED = "example-org/app-one";
const STAYS = "example-org/stays-put";

const MAPPING: MappingEntry[] = [{ repo: MOVED, toAccountId: TARGET }];

const TABLES = [
  "CiCheckResult",
  "BlockEpisode",
  "ReviewFinding",
  "ReviewerOutcome",
  "PlanDocument",
  "PatrolFinding",
  "RepoCronRun",
  "ReadinessSnapshot",
  "CoverageSnapshot",
  "VerificationCheck",
  "PrFinding",
  "PullRequestEvent",
  "TaskEvent",
  "SystemCronTrigger",
  "SystemCronDefinition",
  "PullRequest",
  "Task",
  "Session",
];

async function clear(db: PrismaClient): Promise<void> {
  for (const t of TABLES) await db.$executeRawUnsafe(`DELETE FROM "${t}";`);
}

/** One row of every moved kind for MOVED, plus a few rows that must stay. */
async function seed(db: PrismaClient): Promise<void> {
  await db.$executeRawUnsafe(
    `INSERT INTO "Session" ("slug","accountId","homeRepo","updatedAt")
     VALUES ('sess-one',$1,$2,now()), ('sess-stays',$1,$3,now());`,
    SOURCE,
    MOVED,
    STAYS,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "Task" ("id","accountId","title","status","repo","session","updatedAt")
     VALUES ('T-ONE-1',$1,'one','pending',$2,'sess-one',now()),
            ('T-ONE-2',$1,'two','done',$2,NULL,now()),
            ('T-ONE-3',$1,'repo-less task in a moved session','pending',NULL,'sess-one',now()),
            ('T-STAYS-1',$1,'stays','pending',$3,'sess-stays',now());`,
    SOURCE,
    MOVED,
    STAYS,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "TaskEvent" ("id","taskId","field","method","at")
     VALUES ('ev-1','T-ONE-1','status','update','2026-01-01T00:00:00.000Z');`,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "PlanDocument" ("id","accountId","session","kind","number","repo","path","repos","updatedAt")
     VALUES ('doc-one',$1,'sess-one','plan',1,$2,'planning/sess-one/PLAN.md',ARRAY[$2]::TEXT[],now());`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","updatedAt")
     VALUES ('pr-one',$1,$2,7,now()), ('pr-stays',$1,$3,7,now());`,
    SOURCE,
    MOVED,
    STAYS,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "CiCheckResult" ("id","accountId","prRecordId","repo","commitSha","workflowName","phase","attemptCount","updatedAt")
     VALUES ('ci-one',$1,'pr-one',$2,'abc123','CI','post_merge',1,now());`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "ReviewerOutcome" ("id","accountId","prRecordId","repo","passKey","commitSha","reviewerType","returnedCount","survivedCount","postedCount","verdict","totalFindings")
     VALUES ('ro-one',$1,'pr-one',$2,'commit:abc123','abc123','example:reviewer',1,1,1,'COMMENT',1);`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "ReviewFinding" ("id","accountId","prRecordId","repo","passKey","commitSha","position","reviewers","verification","posted","title")
     VALUES ('rf-one',$1,'pr-one',$2,'commit:abc123','abc123',0,ARRAY['example:reviewer']::TEXT[],'verified',true,'Example finding');`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "VerificationCheck" ("id","accountId","taskId","prRecordId","repo","checkName","status","at")
     VALUES ('vc-one',$1,'T-ONE-1','pr-one',$2,'test','ran_passed','2026-01-01T00:00:00.000Z');`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "CoverageSnapshot" ("id","accountId","repo","branch","commitSha","linesCovered","linesTotal","linesPct","tool","measuredAt")
     VALUES ('cov-one',$1,$2,'main','abc123',1,2,50,'lcov',now());`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "ReadinessSnapshot" ("id","accountId","repo","commitSha","level","passing","failing","checks","catalogueVersion","measuredAt")
     VALUES ('rdy-one',$1,$2,'abc123',2,3,1,'[]'::jsonb,'1',now());`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "RepoCronRun" ("id","accountId","cronId","repo","startedAt","finishedAt","commitSha","outcome","metrics")
     VALUES ('run-one',$1,'example-scan',$2,now(),now(),'abc123','ok','{}'::jsonb);`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "PatrolFinding" ("id","accountId","cronId","repo","fingerprint","status","firstSeen","lastSeen","history","updatedAt")
     VALUES ('pf-one',$1,'example-scan',$2,'fp-1','open',now(),now(),'[]'::jsonb,now());`,
    SOURCE,
    MOVED,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "BlockEpisode" ("id","accountId","subjectKind","subjectId","repo","reasonCode","resolver","hitl","startTime")
     VALUES ('be-one',$1,'pull_request','pr-one',$2,'main_red','automation',false,now());`,
    SOURCE,
    MOVED,
  );
}

async function accountOf(
  db: PrismaClient,
  table: string,
  idColumn: string,
  id: string,
): Promise<string | undefined> {
  const rows = await db.$queryRawUnsafe<Array<{ accountId: string }>>(
    `SELECT "accountId" FROM "${table}" WHERE "${idColumn}" = $1;`,
    id,
  );
  return rows[0]?.accountId;
}

/** Every seeded row's account, for before/after equality checks. */
async function snapshot(db: PrismaClient): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const t of [
    "Task",
    "PullRequest",
    "VerificationCheck",
    "CoverageSnapshot",
    "ReadinessSnapshot",
    "RepoCronRun",
    "PatrolFinding",
    "ReviewerOutcome",
    "ReviewFinding",
    "CiCheckResult",
    "BlockEpisode",
    "PlanDocument",
    "SystemCronDefinition",
  ]) {
    out[t] = await db.$queryRawUnsafe(
      `SELECT "id","accountId" FROM "${t}" ORDER BY "id";`,
    );
  }
  out.Session = await db.$queryRawUnsafe(
    `SELECT "slug","accountId" FROM "Session" ORDER BY "slug","accountId";`,
  );
  return out;
}

async function expectRefusal(
  run: () => Promise<unknown>,
  pattern: RegExp,
): Promise<MoveRefusedError> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MoveRefusedError);
  const refusal = caught as MoveRefusedError;
  expect(refusal.reasons.join("\n")).toMatch(pattern);
  return refusal;
}

describeOrSkip("task data move (integration)", () => {
  let db: PrismaClient;

  beforeEach(async () => {
    db = createPrismaClient(TEST_DB as string);
    await clear(db);
    await seed(db);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe('DROP TABLE IF EXISTS "ExampleScopedThing";');
    await clear(db);
    await db.$disconnect();
  });

  it("preview counts every account-scoped table without writing", async () => {
    const before = await snapshot(db);
    const plan = await planMove(db, MAPPING);

    expect(plan.counts).toEqual({
      Task: 3,
      PullRequest: 1,
      Session: 1,
      PlanDocument: 1,
      VerificationCheck: 1,
      CoverageSnapshot: 1,
      ReadinessSnapshot: 1,
      RepoCronRun: 1,
      PatrolFinding: 1,
      ReviewerOutcome: 1,
      ReviewFinding: 1,
      CiCheckResult: 1,
      BlockEpisode: 1,
      SystemCronDefinition: 0,
      SystemCronTrigger: 0,
    });
    expect(await snapshot(db)).toEqual(before);
  });

  it("apply moves exactly the repo's records and leaves everything else", async () => {
    const receipt = await applyMove(db, MAPPING);

    expect(receipt.rows).toHaveLength(15);
    for (const [table, id] of [
      ["Task", "T-ONE-1"],
      ["Task", "T-ONE-2"],
      ["Task", "T-ONE-3"],
      ["PullRequest", "pr-one"],
      ["VerificationCheck", "vc-one"],
      ["CoverageSnapshot", "cov-one"],
      ["ReadinessSnapshot", "rdy-one"],
      ["RepoCronRun", "run-one"],
      ["PatrolFinding", "pf-one"],
      ["ReviewerOutcome", "ro-one"],
      ["ReviewFinding", "rf-one"],
      ["CiCheckResult", "ci-one"],
      ["BlockEpisode", "be-one"],
      ["PlanDocument", "doc-one"],
    ] as const) {
      expect(await accountOf(db, table, "id", id)).toBe(TARGET);
    }
    expect(await accountOf(db, "Session", "slug", "sess-one")).toBe(TARGET);
    // Untouched: the other repo and its session.
    expect(await accountOf(db, "Task", "id", "T-STAYS-1")).toBe(SOURCE);
    expect(await accountOf(db, "PullRequest", "id", "pr-stays")).toBe(SOURCE);
    expect(await accountOf(db, "Session", "slug", "sess-stays")).toBe(SOURCE);
    // Child rows keep pointing at their (moved) parent.
    const events = await db.$queryRawUnsafe<Array<{ taskId: string }>>(
      `SELECT "taskId" FROM "TaskEvent" WHERE "id" = 'ev-1';`,
    );
    expect(events).toEqual([{ taskId: "T-ONE-1" }]);
    // The receipt names every row with where it came from.
    expect(receipt.rows).toContainEqual({
      table: "Session",
      id: "sess-one",
      from: SOURCE,
      to: TARGET,
    });
  });

  it("apply is transactional: a failure before commit moves nothing", async () => {
    const before = await snapshot(db);
    await expect(
      applyMove(db, MAPPING, {
        beforeCommit: () => {
          throw new Error("receipt write failed");
        },
      }),
    ).rejects.toThrow("receipt write failed");
    expect(await snapshot(db)).toEqual(before);
  });

  it("is safe to rerun: a second preview and apply find nothing to move", async () => {
    await applyMove(db, MAPPING);
    const after = await snapshot(db);

    const plan = await planMove(db, MAPPING);
    expect(Object.values(plan.counts).every((n) => n === 0)).toBe(true);

    const second = await applyMove(db, MAPPING);
    expect(second.rows).toEqual([]);
    expect(await snapshot(db)).toEqual(after);
  });

  describe("system cron selections", () => {
    const insertCron = (
      accountId: string,
      id: string,
      repos: string[],
      enabled: boolean,
      scope = "selected",
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO "SystemCronDefinition" ("id","accountId","name","schedule","titleTemplate","descriptionTemplate","repoScope","repos","enabled","updatedAt")
         VALUES ($1,$2,'Example','0 * * * *','t {repo}','d {repo}',$3,$4::TEXT[],$5,now());`,
        id,
        accountId,
        scope,
        repos,
        enabled,
      );
    const crons = () =>
      db.$queryRawUnsafe<
        Array<{
          id: string;
          accountId: string;
          repos: string[];
          enabled: boolean;
        }>
      >(
        `SELECT "id","accountId","repos","enabled" FROM "SystemCronDefinition" ORDER BY "accountId","id";`,
      );

    it("moves the repo between selected lists without touching anything else", async () => {
      await insertCron(SOURCE, "example-cron", [MOVED, STAYS], true);
      await insertCron(TARGET, "example-cron", ["example-org/other"], false);
      await insertCron(TARGET, "all-cron", [], true, "all");
      const before = await crons();

      const preview = await planMove(db, MAPPING);
      expect(preview.cronSelections.map((c) => c.accountId).sort()).toEqual(
        [TARGET, SOURCE].sort(),
      );
      expect(await crons()).toEqual(before);

      const receipt = await applyMove(db, MAPPING);
      const after = await crons();
      const pick = (acct: string, id: string) =>
        after.find((c) => c.accountId === acct && c.id === id);
      expect(pick(SOURCE, "example-cron")?.repos).toEqual([STAYS]);
      expect(pick(TARGET, "example-cron")?.repos).toEqual([
        "example-org/other",
        MOVED,
      ]);
      expect(pick(TARGET, "all-cron")?.repos).toEqual([]);
      expect(after.map((c) => [c.accountId, c.id, c.enabled])).toEqual(
        before.map((c) => [c.accountId, c.id, c.enabled]),
      );

      await applyReverse(db, receipt);
      expect(await crons()).toEqual(before);
    });

    it("never creates a cron in the target and keeps an emptied one enabled", async () => {
      await insertCron(SOURCE, "example-cron", [MOVED], true);
      const receipt = await applyMove(db, MAPPING);
      const after = await crons();
      expect(after).toEqual([
        { id: "example-cron", accountId: SOURCE, repos: [], enabled: true },
      ]);
      await applyReverse(db, receipt);
      expect((await crons())[0]?.repos).toEqual([MOVED]);
    });

    it("swaps repos moving in opposite directions within the same cron id", async () => {
      const INBOUND = "example-org/app-two";
      await insertCron(SOURCE, "example-cron", [MOVED, STAYS], true);
      await insertCron(
        TARGET,
        "example-cron",
        [INBOUND, "example-org/other"],
        true,
      );
      const before = await crons();
      const swap: MappingEntry[] = [
        { repo: MOVED, toAccountId: TARGET },
        { repo: INBOUND, toAccountId: SOURCE },
      ];

      const preview = await planMove(db, swap);
      expect(preview.cronSelections).toHaveLength(2);
      expect(await crons()).toEqual(before);

      const receipt = await applyMove(db, swap);
      const after = await crons();
      const pick = (acct: string) =>
        after.find((c) => c.accountId === acct && c.id === "example-cron");
      expect(pick(SOURCE)?.repos).toEqual([STAYS, INBOUND]);
      expect(pick(TARGET)?.repos).toEqual(["example-org/other", MOVED]);

      await applyReverse(db, receipt);
      expect(await crons()).toEqual(before);
    });

    it("reverses a receipt written before cron selections existed", async () => {
      const receipt = await applyMove(db, MAPPING);
      const { cronSelections: _omit, ...legacy } = receipt;
      await applyReverse(db, parseReceipt(JSON.parse(JSON.stringify(legacy))));
      expect(await accountOf(db, "Task", "id", "T-ONE-1")).toBe(SOURCE);
    });
  });

  it("reverse puts back exactly what was moved, and only that", async () => {
    const before = await snapshot(db);
    const receipt = await applyMove(db, MAPPING);

    // Work created in the target account after the move is not touched.
    await db.$executeRawUnsafe(
      `INSERT INTO "Task" ("id","accountId","title","status","repo","updatedAt")
       VALUES ('T-ONE-NEW',$1,'new after move','pending',$2,now());`,
      TARGET,
      MOVED,
    );

    const preview = await planReverse(db, receipt);
    expect(preview.counts.Task).toBe(3);
    expect(await accountOf(db, "Task", "id", "T-ONE-1")).toBe(TARGET);

    await applyReverse(db, receipt);
    const restored = await snapshot(db);
    const byId = (a: { id: string }, b: { id: string }) =>
      a.id.localeCompare(b.id);
    expect((restored.Task as Array<{ id: string }>).sort(byId)).toEqual(
      [
        ...(before.Task as Array<{ id: string }>),
        { id: "T-ONE-NEW", accountId: TARGET },
      ].sort(byId),
    );
    const { Task: _a, ...restRestored } = restored;
    const { Task: _b, ...restBefore } = before;
    expect(restRestored).toEqual(restBefore);

    // Reverse is also safe to rerun.
    const again = await planReverse(db, receipt);
    expect(Object.values(again.counts).every((n) => n === 0)).toBe(true);
  });

  it("reverse refuses when a moved-back row would collide in the source", async () => {
    const receipt = await applyMove(db, MAPPING);
    await db.$executeRawUnsafe(
      `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","updatedAt")
       VALUES ('pr-dup',$1,$2,7,now());`,
      SOURCE,
      MOVED,
    );
    const before = await snapshot(db);
    await expectRefusal(() => applyReverse(db, receipt), /PullRequest/);
    expect(await snapshot(db)).toEqual(before);
  });

  describe("refusals (nothing is written)", () => {
    it("refuses a repo mapped twice, case-insensitively", () => {
      expect(() =>
        parseMapping({
          repos: [
            { repo: MOVED, toAccountId: TARGET },
            { repo: MOVED.toUpperCase(), toAccountId: OTHER },
          ],
        }),
      ).toThrow(/mapped more than once/);
    });

    it("refuses a session spanning a moved and an unmoved repo", async () => {
      await db.$executeRawUnsafe(
        `UPDATE "Task" SET "session" = 'sess-one' WHERE "id" = 'T-STAYS-1';`,
      );
      const before = await snapshot(db);
      await expectRefusal(
        () => applyMove(db, MAPPING),
        /session "sess-one".*spans/,
      );
      expect(await snapshot(db)).toEqual(before);
    });

    it("refuses a session whose repos are mapped to different accounts", async () => {
      await db.$executeRawUnsafe(
        `UPDATE "Task" SET "session" = 'sess-one' WHERE "id" = 'T-STAYS-1';`,
      );
      await expectRefusal(
        () => planMove(db, [...MAPPING, { repo: STAYS, toAccountId: OTHER }]),
        /session "sess-one".*spans/,
      );
    });

    it("refuses a planning document spanning accounts", async () => {
      await db.$executeRawUnsafe(
        `UPDATE "PlanDocument" SET "repos" = ARRAY[$1,$2]::TEXT[] WHERE "id" = 'doc-one';`,
        MOVED,
        STAYS,
      );
      const before = await snapshot(db);
      await expectRefusal(
        () => applyMove(db, MAPPING),
        /document doc-one.*spans/,
      );
      expect(await snapshot(db)).toEqual(before);
    });

    it("refuses a unique-key collision in the target account", async () => {
      await db.$executeRawUnsafe(
        `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","updatedAt")
         VALUES ('pr-target',$1,$2,7,now());`,
        TARGET,
        MOVED,
      );
      const before = await snapshot(db);
      await expectRefusal(() => applyMove(db, MAPPING), /PullRequest.*pr-one/);
      expect(await snapshot(db)).toEqual(before);
    });

    it("refuses a session slug already used in the target account", async () => {
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" ("slug","accountId","updatedAt") VALUES ('SESS-ONE',$1,now());`,
        TARGET,
      );
      await expectRefusal(() => planMove(db, MAPPING), /Session.*sess-one/);
    });

    it("refuses a verification check that would split from its task", async () => {
      await db.$executeRawUnsafe(
        `INSERT INTO "VerificationCheck" ("id","accountId","taskId","repo","checkName","status","at")
         VALUES ('vc-split',$1,'T-ONE-1',$2,'lint','ran_passed','2026-01-01T00:00:00.000Z');`,
        SOURCE,
        STAYS,
      );
      const before = await snapshot(db);
      await expectRefusal(
        () => applyMove(db, MAPPING),
        /verification check vc-split/,
      );
      expect(await snapshot(db)).toEqual(before);
    });

    it("refuses when the database has an account-scoped table it does not handle", async () => {
      await db.$executeRawUnsafe(
        `CREATE TABLE "ExampleScopedThing" ("id" TEXT PRIMARY KEY, "accountId" TEXT NOT NULL);`,
      );
      const before = await snapshot(db);
      await expectRefusal(() => planMove(db, MAPPING), /ExampleScopedThing/);
      await expectRefusal(() => applyMove(db, MAPPING), /ExampleScopedThing/);
      expect(await snapshot(db)).toEqual(before);
    });
  });

  describe("CLI", () => {
    function io() {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        deps: {
          db,
          stdout: (s: string) => out.push(s),
          stderr: (s: string) => err.push(s),
        },
      };
    }

    function writeMapping(dir: string): string {
      const path = join(dir, "mapping.json");
      writeFileSync(path, JSON.stringify({ repos: MAPPING }));
      return path;
    }

    it("previews by default, then applies with a receipt and reverses from it", async () => {
      const dir = mkdtempSync(join(tmpdir(), "task-data-move-"));
      const mapping = writeMapping(dir);
      const receiptPath = join(dir, "receipt.json");
      const before = await snapshot(db);

      const preview = io();
      expect(
        await runMoveTaskDataCli(["--mapping", mapping], preview.deps),
      ).toBe(0);
      expect(preview.out.join("\n")).toMatch(/PREVIEW/);
      expect(preview.out.join("\n")).toMatch(/Task\s+3/);
      expect(await snapshot(db)).toEqual(before);

      const noReceipt = io();
      expect(
        await runMoveTaskDataCli(
          ["--mapping", mapping, "--apply"],
          noReceipt.deps,
        ),
      ).toBe(2);
      expect(noReceipt.err.join("\n")).toMatch(/--receipt/);

      const apply = io();
      expect(
        await runMoveTaskDataCli(
          ["--mapping", mapping, "--apply", "--receipt", receiptPath],
          apply.deps,
        ),
      ).toBe(0);
      expect(existsSync(receiptPath)).toBe(true);
      const receipt = JSON.parse(
        readFileSync(receiptPath, "utf8"),
      ) as MoveReceipt;
      expect(receipt.rows).toHaveLength(15);
      expect(await accountOf(db, "Task", "id", "T-ONE-1")).toBe(TARGET);

      // An existing receipt is never overwritten.
      const clobber = io();
      expect(
        await runMoveTaskDataCli(
          ["--mapping", mapping, "--apply", "--receipt", receiptPath],
          clobber.deps,
        ),
      ).toBe(2);

      const reversePreview = io();
      expect(
        await runMoveTaskDataCli(
          ["--reverse", receiptPath],
          reversePreview.deps,
        ),
      ).toBe(0);
      expect(await accountOf(db, "Task", "id", "T-ONE-1")).toBe(TARGET);

      const reverse = io();
      expect(
        await runMoveTaskDataCli(
          ["--reverse", receiptPath, "--apply"],
          reverse.deps,
        ),
      ).toBe(0);
      expect(await snapshot(db)).toEqual(before);
    });

    it("exits 1 and prints every reason on a refusal", async () => {
      const dir = mkdtempSync(join(tmpdir(), "task-data-move-"));
      const mapping = writeMapping(dir);
      await db.$executeRawUnsafe(
        `INSERT INTO "PullRequest" ("id","accountId","repo","prNumber","updatedAt")
         VALUES ('pr-target',$1,$2,7,now());`,
        TARGET,
        MOVED,
      );
      const run = io();
      expect(await runMoveTaskDataCli(["--mapping", mapping], run.deps)).toBe(
        1,
      );
      expect(run.err.join("\n")).toMatch(/REFUSED/);
      expect(run.err.join("\n")).toMatch(/pr-one/);
    });
  });
});
