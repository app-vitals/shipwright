/**
 * task-store/src/prs.fields.integration.test.ts
 *
 * PullRequestService.list() with a `fields` projection against a real Postgres
 * DB: keyset paging (and the ?blocked=true offset cursor) with non-sort fields
 * visits each PR exactly once. Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
 * skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { parseFields } from "./lib/fields-projection.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { PR_FIELDS_SPEC } from "./routes/prs.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const T1 = new Date("2026-01-01T00:00:00.000Z");
const T2 = new Date("2026-01-02T00:00:00.000Z");
// [id, prNumber, createdAt, blocked] — shared createdAt values force the
// (createdAt, id) tiebreak.
const ROWS: Array<[string, number, Date, boolean]> = [
  ["pf-05", 5, T1, true],
  ["pf-02", 2, T1, false],
  ["pf-04", 4, T1, true],
  ["pf-01", 1, T2, false],
  ["pf-03", 3, T2, true],
  ["pf-07", 7, T2, true],
  ["pf-06", 6, T2, false],
];

describeOrSkip(
  "PullRequestService.list fields projection (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
      for (const [id, prNumber, createdAt, blocked] of ROWS) {
        await prisma.pullRequest.create({
          data: {
            accountId: DEFAULT_ACCOUNT_ID,
            id,
            repo: "org/fields",
            prNumber,
            blocked,
            createdAt,
          },
        });
      }
      service = new PullRequestService(prisma);
    });

    afterEach(async () => {
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.$disconnect();
    });

    async function walk(
      fieldsRaw: string | undefined,
      limit: number,
      blocked?: boolean,
    ) {
      const fields = fieldsRaw
        ? parseFields(fieldsRaw, PR_FIELDS_SPEC)
        : undefined;
      const ids: string[] = [];
      const cursors: Array<string | null | undefined> = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 50; guard++) {
        const page = await service.list(SYSTEM_PRINCIPAL, {
          limit,
          cursor,
          fields,
          blocked,
        });
        ids.push(...page.prs.map((p) => p.id));
        cursors.push(page.nextCursor);
        if (!page.nextCursor) return { ids, cursors };
        cursor = page.nextCursor;
      }
      throw new Error("walk did not terminate");
    }

    it("pages a seeded set with non-sort fields, each PR exactly once", async () => {
      const { ids } = await walk("state,repo", 3);
      expect(ids).toHaveLength(ROWS.length);
      expect(new Set(ids).size).toBe(ROWS.length);
    });

    it("produces the same cursors and order with and without fields", async () => {
      const plain = await walk(undefined, 3);
      const projected = await walk("state", 3);
      expect(projected.ids).toEqual(plain.ids);
      expect(projected.cursors).toEqual(plain.cursors);
    });

    it("pages ?blocked=true with fields, each blocked PR exactly once", async () => {
      // `blocked` is not requested: it must still be selected to filter.
      const { ids } = await walk("prNumber", 2, true);
      expect(ids.sort()).toEqual(["pf-03", "pf-04", "pf-05", "pf-07"]);
      const plain = await walk(undefined, 2, true);
      const projected = await walk("prNumber", 2, true);
      expect(projected.ids).toEqual(plain.ids);
      expect(projected.cursors).toEqual(plain.cursors);
    });

    it("selects only the requested columns", async () => {
      const page = await service.list(SYSTEM_PRINCIPAL, {
        limit: 50,
        fields: parseFields("prNumber", PR_FIELDS_SPEC),
      });
      const first = page.prs[0] as unknown as Record<string, unknown>;
      expect(first).not.toHaveProperty("title");
      expect(first).not.toHaveProperty("findings");
      expect(first.prNumber).toBeDefined();
    });
  },
);
