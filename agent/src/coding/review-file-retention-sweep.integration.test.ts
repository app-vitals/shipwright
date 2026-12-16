import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import {
  buildReviewFileRetentionDeps,
  sweepReviewFiles,
} from "./review-file-retention-sweep.ts";

const NOW = new Date("2026-12-10T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("review file retention sweep (real filesystem)", () => {
  let ws: string;
  let dir: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "review-retention-"));
    dir = join(ws, "state", "reviews");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  function touch(name: string, ageDays: number) {
    const p = join(dir, name);
    writeFileSync(p, "x");
    const t = new Date(NOW.getTime() - ageDays * DAY);
    utimesSync(p, t, t);
  }

  test("deletes only old, unstaged review files", async () => {
    touch("PR_REVIEW_1.md", 40);
    touch("pr_review_1.json", 40);
    touch("PR_REVIEW_2.md", 1);
    touch("PR_REVIEW_3.md", 40);
    touch("keep.txt", 400);

    const deps = buildReviewFileRetentionDeps({
      workspacePath: ws,
      clock: FixedClock(NOW),
      getRetentionDays: () => 30,
      fetchFn: async () =>
        new Response(
          JSON.stringify({ prs: [{ prNumber: 3 }], nextCursor: null }),
        ),
    });
    process.env.SHIPWRIGHT_TASK_STORE_URL ??= "http://store.test";
    const s = await sweepReviewFiles({
      ...deps,
      listStagedPrNumbers: async () => new Set([3]),
    });

    expect(s.deleted).toBe(2);
    expect(existsSync(join(dir, "PR_REVIEW_1.md"))).toBe(false);
    expect(existsSync(join(dir, "pr_review_1.json"))).toBe(false);
    expect(existsSync(join(dir, "PR_REVIEW_2.md"))).toBe(true);
    expect(existsSync(join(dir, "PR_REVIEW_3.md"))).toBe(true);
    expect(existsSync(join(dir, "keep.txt"))).toBe(true);
  });

  test("a missing reviews directory is a no-op", async () => {
    rmSync(dir, { recursive: true });
    const deps = buildReviewFileRetentionDeps({
      workspacePath: ws,
      clock: FixedClock(NOW),
      getRetentionDays: () => 30,
    });
    expect(await sweepReviewFiles(deps)).toEqual({ deleted: 0, failed: 0 });
  });
});
