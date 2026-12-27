import { describe, expect, mock, spyOn, test } from "bun:test";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import {
  type ReviewFileRetentionDeps,
  reviewFilePrNumber,
  sweepReviewFiles,
} from "./review-file-retention-sweep.ts";
import { createReviewRetentionDaysRef } from "./review-retention-days-ref.ts";

const NOW = new Date("2026-12-10T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (d: number) => NOW.getTime() - d * DAY;

function makeDeps(
  files: Record<string, number>,
  over: Partial<ReviewFileRetentionDeps> = {},
) {
  const deleted: string[] = [];
  const deps: ReviewFileRetentionDeps = {
    clock: FixedClock(NOW),
    getRetentionDays: () => 30,
    listFiles: () => Object.keys(files),
    mtimeMs: (n) => files[n] ?? null,
    deleteFile: (n) => {
      deleted.push(n);
    },
    listStagedPrNumbers: async () => new Set<number>(),
    ...over,
  };
  return { deps, deleted };
}

describe("sweepReviewFiles", () => {
  test("deletes old unstaged files, keeps new, staged and non-matching", async () => {
    const { deps, deleted } = makeDeps(
      {
        "PR_REVIEW_1.md": ago(40),
        "pr_review_1.json": ago(40),
        "PR_REVIEW_2.md": ago(5),
        "PR_REVIEW_3.md": ago(90),
        "pr_review_3.json": ago(90),
        "notes.md": ago(90),
        "PR_REVIEW_4.md.bak": ago(90),
        "pr_review_x.json": ago(90),
      },
      { listStagedPrNumbers: async () => new Set([3]) },
    );
    const s = await sweepReviewFiles(deps);
    expect(deleted.sort()).toEqual(["PR_REVIEW_1.md", "pr_review_1.json"]);
    expect(s).toEqual({ deleted: 2, failed: 0 });
  });

  test("period 0 deletes nothing and skips the staged lookup", async () => {
    const lookup = mock(async () => new Set<number>());
    const { deps, deleted } = makeDeps(
      { "PR_REVIEW_1.md": ago(999) },
      { getRetentionDays: () => 0, listStagedPrNumbers: lookup },
    );
    await sweepReviewFiles(deps);
    expect(deleted).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  test("staged lookup failure deletes nothing and warns", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { deps, deleted } = makeDeps(
      { "PR_REVIEW_1.md": ago(99) },
      {
        listStagedPrNumbers: async () => {
          throw new Error("503");
        },
      },
    );
    const s = await sweepReviewFiles(deps);
    expect(deleted).toEqual([]);
    expect(s.deleted).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("one undeletable file does not stop the rest", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const deleted: string[] = [];
    const { deps } = makeDeps(
      { "PR_REVIEW_1.md": ago(99), "PR_REVIEW_2.md": ago(99) },
      {
        deleteFile: (n) => {
          if (n === "PR_REVIEW_1.md") throw new Error("EPERM");
          deleted.push(n);
        },
      },
    );
    const s = await sweepReviewFiles(deps);
    expect(deleted).toEqual(["PR_REVIEW_2.md"]);
    expect(s).toEqual({ deleted: 1, failed: 1 });
    warn.mockRestore();
  });

  test("never throws when listing fails", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { deps } = makeDeps(
      {},
      {
        listFiles: () => {
          throw new Error("boom");
        },
      },
    );
    await expect(sweepReviewFiles(deps)).resolves.toEqual({
      deleted: 0,
      failed: 0,
    });
    warn.mockRestore();
  });
});

describe("reviewRetentionDaysRef", () => {
  test("defaults to 30 and falls back when absent", () => {
    const ref = createReviewRetentionDaysRef();
    expect(ref.get()).toBe(30);
    expect(ref.hasSynced()).toBe(false);
    ref.set(7);
    expect(ref.get()).toBe(7);
    ref.set(0);
    expect(ref.get()).toBe(0);
    ref.set(undefined);
    expect(ref.get()).toBe(30);
  });
});

const PER_PR_NAMES = [
  "PR_REVIEW_7.md",
  "pr_review_7.json",
  "pr_review_7.disclosure.json",
  "pr_review_7.disclosure.0123456789abcdef0123456789abcdef01234567.json",
  "pr_review_7.disclosure.err",
  "pr_review_7.disclosure.0123456789abcdef0123456789abcdef01234567.err",
  "pr_7_reviewer_code-reviewer.json",
  "pr_7_reviewer_acme_security.reviewer.json",
  "pr_7_verifier.json",
  "pr_7.diff",
  "pr_7_files.txt",
  "pr_7_claude_md.md",
  "pr_7_siblings.txt",
  "pr_7_dependencies.txt",
  "pr_7_dependencies_installed.json",
];

describe("reviewFilePrNumber", () => {
  for (const name of PER_PR_NAMES) {
    test(`extracts the PR number from ${name}`, () => {
      expect(reviewFilePrNumber(name)).toBe(7);
    });
  }

  for (const name of [
    "notes.md",
    "pr_7.diff.bak",
    "pr_x.diff",
    "pr_7_reviewer_.json",
    "pr_7_reviewer_a/b.json",
    "pr_7_other.txt",
    "xpr_7_files.txt",
    "pr_post_7.json",
  ]) {
    test(`ignores ${name}`, () => {
      expect(reviewFilePrNumber(name)).toBeNull();
    });
  }
});

describe("sweepReviewFiles per-PR artifacts", () => {
  for (const name of PER_PR_NAMES) {
    test(`deletes old ${name}`, async () => {
      const { deps, deleted } = makeDeps({ [name]: ago(40) });
      const s = await sweepReviewFiles(deps);
      expect(deleted).toEqual([name]);
      expect(s).toEqual({ deleted: 1, failed: 0 });
    });

    test(`keeps ${name} when its PR is staged`, async () => {
      const { deps, deleted } = makeDeps(
        { [name]: ago(40) },
        { listStagedPrNumbers: async () => new Set([7]) },
      );
      await sweepReviewFiles(deps);
      expect(deleted).toEqual([]);
    });

    test(`keeps recent ${name}`, async () => {
      const { deps, deleted } = makeDeps({ [name]: ago(1) });
      await sweepReviewFiles(deps);
      expect(deleted).toEqual([]);
    });

    test(`retention 0 keeps ${name}`, async () => {
      const { deps, deleted } = makeDeps(
        { [name]: ago(999) },
        { getRetentionDays: () => 0 },
      );
      await sweepReviewFiles(deps);
      expect(deleted).toEqual([]);
    });
  }

  test("a file that belongs to no PR is never deleted", async () => {
    const { deps, deleted } = makeDeps({
      "notes.md": ago(999),
      "pr_post_7.json": ago(999),
    });
    await sweepReviewFiles(deps);
    expect(deleted).toEqual([]);
  });
});
