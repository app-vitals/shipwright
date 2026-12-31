/**
 * Periodic pass: delete stale review artifact files from `state/reviews/`.
 *
 * Only the per-PR files the review skill writes are ever considered (see
 * `REVIEW_FILE_RE`), and only when their modification time is older than `reviewRetentionDays`.
 * Files of a PR the task store still marks `staged` are kept (the
 * staged-review walkthrough and the review-posting guide read them). If the
 * staged lookup fails nothing is deleted this tick. Period 0 disables the
 * sweep. Never throws; one undeletable file does not stop the rest.
 */
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "@app-vitals/agent-runtime/clock";
import { SystemClock } from "@app-vitals/agent-runtime/clock";
import { resolveWorkspacePath } from "./check-helpers.ts";
import { reviewRetentionDaysRef } from "./review-retention-days-ref.ts";
import { resolveTaskStoreConfig } from "./task-store-client.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 1000;
/**
 * Every per-PR artifact under state/reviews/. One anchored alternative per
 * name (no wildcard); exactly one capture group matches, holding the PR number.
 * The `_reviewer_{type}` and `_verifier` names are legacy: the current review
 * skill no longer writes them, but files from earlier plugin versions still need
 * sweeping. Those versions limited `{type}` to `A-Za-z0-9._-`.
 */
export const REVIEW_FILE_RE = new RegExp(
  `^(?:${[
    "PR_REVIEW_(\\d+)\\.md",
    "pr_review_(\\d+)\\.json",
    "pr_review_(\\d+)\\.disclosure(?:\\.[0-9a-f]{7,64})?\\.(?:json|err)",
    "pr_(\\d+)_reviewer_[A-Za-z0-9._-]+\\.json",
    "pr_(\\d+)_verifier\\.json",
    "pr_(\\d+)\\.diff",
    "pr_(\\d+)_files\\.txt",
    "pr_(\\d+)_claude_md\\.md",
    "pr_(\\d+)_principles\\.yml",
    "pr_(\\d+)_security\\.md",
    "pr_(\\d+)_siblings\\.txt",
    "pr_(\\d+)_dependencies\\.txt",
    "pr_(\\d+)_dependencies_installed\\.json",
  ].join("|")})$`,
);

/** PR number a review artifact belongs to, or null if it is not one. */
export function reviewFilePrNumber(name: string): number | null {
  const m = REVIEW_FILE_RE.exec(name);
  const digits = m?.slice(1).find((g) => g !== undefined);
  return digits === undefined ? null : Number(digits);
}

export interface ReviewFileRetentionDeps {
  clock: Clock;
  getRetentionDays: () => number;
  /** Names of the entries directly under state/reviews/. */
  listFiles: () => string[];
  /** Modification time (ms epoch), or null if the file is gone. */
  mtimeMs: (name: string) => number | null;
  deleteFile: (name: string) => void;
  /** PR numbers the task store still marks staged. Throws on failure. */
  listStagedPrNumbers: () => Promise<Set<number>>;
}

export interface ReviewFileRetentionSummary {
  deleted: number;
  failed: number;
}

export async function sweepReviewFiles(
  deps: ReviewFileRetentionDeps,
): Promise<ReviewFileRetentionSummary> {
  const summary = { deleted: 0, failed: 0 };
  try {
    const days = deps.getRetentionDays();
    if (!(days > 0)) return summary;

    const candidates = deps
      .listFiles()
      .map((name) => ({ name, pr: reviewFilePrNumber(name) }))
      .filter((c): c is { name: string; pr: number } => c.pr !== null);
    if (candidates.length === 0) return summary;

    let staged: Set<number>;
    try {
      staged = await deps.listStagedPrNumbers();
    } catch (err) {
      console.warn(
        `[review-file-retention] staged lookup failed; deleting nothing: ${String(err)}`,
      );
      return summary;
    }

    const cutoff = deps.clock.now().getTime() - days * DAY_MS;
    for (const { name, pr } of candidates) {
      if (staged.has(pr)) continue;
      try {
        const mtime = deps.mtimeMs(name);
        if (mtime === null || mtime >= cutoff) continue;
        deps.deleteFile(name);
        summary.deleted++;
      } catch (err) {
        summary.failed++;
        console.warn(
          `[review-file-retention] could not delete ${name}: ${String(err)}`,
        );
      }
    }
    console.log(
      `[review-file-retention] deleted ${summary.deleted} review file(s)` +
        (summary.failed ? `, ${summary.failed} failed` : ""),
    );
  } catch (err) {
    console.warn(`[review-file-retention] sweep failed: ${String(err)}`);
  }
  return summary;
}

export function buildReviewFileRetentionDeps(
  opts: {
    workspacePath?: string;
    clock?: Clock;
    getRetentionDays?: () => number;
    fetchFn?: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  } = {},
): ReviewFileRetentionDeps {
  const dir = join(
    opts.workspacePath ?? resolveWorkspacePath(),
    "state",
    "reviews",
  );
  const { baseUrl, authHeaders: headers } = resolveTaskStoreConfig();
  const doFetch = opts.fetchFn ?? fetch;

  return {
    clock: opts.clock ?? SystemClock(),
    getRetentionDays: opts.getRetentionDays ?? reviewRetentionDaysRef.get,
    listFiles: () => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
    mtimeMs: (name) => {
      try {
        return statSync(join(dir, name)).mtimeMs;
      } catch {
        return null;
      }
    },
    deleteFile: (name) => unlinkSync(join(dir, name)),
    listStagedPrNumbers: async () => {
      if (!baseUrl) throw new Error("SHIPWRIGHT_TASK_STORE_URL is not set");
      // PR numbers are per-repo but file names carry only the number, so the
      // set spans every repo: over-keeping is the safe direction.
      const numbers = new Set<number>();
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          staged: "true",
          fields: "prNumber",
          limit: String(PAGE_LIMIT),
          ...(cursor !== null ? { cursor } : {}),
        });
        const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
        if (!res.ok)
          throw new Error(`task-store GET /prs?${params} → ${res.status}`);
        const data = (await res.json()) as {
          prs: { prNumber: number }[];
          nextCursor?: string | null;
        };
        for (const p of data.prs) numbers.add(p.prNumber);
        cursor = data.nextCursor ?? null;
      } while (cursor !== null);
      return numbers;
    },
  };
}
