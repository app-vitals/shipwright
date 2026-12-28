/**
 * agent/src/coding/dispatch-gate-reaction.ts
 *
 * Phase-owned enforce-mode reactions to a required-dispatch gate miss
 * (review-dispatch-gate-4.3). The loop's post-run hook only evaluates and
 * records the outcome (dispatch-gate-recorder.ts); what a miss MEANS lives
 * here, per the Gate Evaluation Contract in plugins/shipwright/CLAUDE.md:
 *
 *   - review, first miss: dismiss an approval (naming the missing reviewers),
 *     or post exactly one follow-up comment for a comment-type review.
 *   - dev-task, first miss: leave code and PR; queue a retry prompt that names
 *     the missing dispatch for the next cycle.
 *   - second miss: the gate route has already blocked the record — nothing
 *     further happens here and the blocked item is not re-dispatched.
 *
 * The task-store gate route owns the state transitions (pending / blocked with
 * a `gate:` reason); this module owns only the side effects around them. The
 * route's enforce-mode response carries `gateMissCount`, the consecutive-miss
 * count derived from the record's gate events (there is no counter column);
 * only a count of 1 (first miss) acts here.
 * Fail-soft: never throws into the loop.
 */

import { ownerOfRepo } from "./check-helpers.ts";
import type { GatePhase } from "./dispatch-gate.ts";

/** Subset of a GitHub PR review the reaction needs. */
export interface GateGithubReview {
  id: number;
  state: string;
  login: string | null;
  submittedAt?: string | null;
}

/** Injected GitHub client; only what the reaction uses. */
export interface GateGithubClient {
  /**
   * Login of the authenticated reviewer (the agent) under the token routed
   * for `repo`'s owner, in the same form `listReviews` reports logins.
   */
  getCurrentLogin(repo: string): Promise<string>;
  listReviews(repo: string, prNumber: number): Promise<GateGithubReview[]>;
  dismissReview(
    repo: string,
    prNumber: number,
    reviewId: number,
    message: string,
  ): Promise<void>;
  commentOnPr(repo: string, prNumber: number, body: string): Promise<void>;
}

/** The record the gate route returns, as far as the reaction reads it. */
export interface GatedRecord {
  repo?: string | null;
  prNumber?: number | null;
  /** Derived count after this call, as the enforce-mode gate response sets it. */
  gateMissCount?: number | null;
  /** PR block flag (a task record has none; it uses `status`). */
  blocked?: boolean | null;
}

export interface GateMiss {
  phase: GatePhase;
  /** PR record id (review) or task id (dev-task). */
  recordId: string;
  missing: string[];
  /** Record state after the enforce-mode gate call. */
  record: GatedRecord | null | undefined;
}

/** Friendly names for the dev-task steps a missing dispatch maps to. */
const DEV_TASK_STEP_NAMES: Record<string, string> = {
  "shipwright:spec-compliance-reviewer":
    "the spec compliance check (Step 6.5, shipwright:spec-compliance-reviewer)",
  "shipwright:docs-refresher":
    "the docs refresh (Step 8.5, shipwright:docs-refresher; or record a skip reason)",
};

/** Retry prompt for the next dev-task cycle, naming each missing dispatch. */
export function buildGateRetryPrompt(missing: readonly string[]): string {
  const named = missing.map(
    (m) =>
      DEV_TASK_STEP_NAMES[m] ?? `the implementation dispatch (subagent ${m})`,
  );
  const lines = missing
    .map((m) => `[missed-step:${m}] <short reason>`)
    .join("\n");
  return (
    `[gate-retry] The previous run skipped required dispatches: ${named.join("; ")}. ` +
    "Do not redo finished work; run the missing dispatch(es) through the Agent tool, then finish the task. " +
    "If you still cannot run one, end your final message with one line per named step, in this form " +
    `(a missing line never blocks the run):\n${lines}`
  );
}

export function dismissMessage(missing: readonly string[]): string {
  return `Dismissed: this review ran without its required reviewers (${missing.join(", ")}). A re-review is queued.`;
}

export function followUpComment(missing: readonly string[]): string {
  return `This review ran without its required reviewers (${missing.join(", ")}). A re-review is queued.`;
}

export interface GateReactionDeps {
  github?: GateGithubClient;
}

export interface GateReaction {
  /** Acts on a miss; resolves once done and never throws. */
  react(miss: GateMiss): Promise<void>;
  /** One-shot: the queued retry prompt for a task, removed on read. */
  takeRetryPrompt(taskId: string): string | undefined;
}

export function createGateReaction(deps: GateReactionDeps): GateReaction {
  const retryPrompts = new Map<string, string>();

  async function reactReview(miss: GateMiss): Promise<void> {
    const { github } = deps;
    const repo = miss.record?.repo;
    const prNumber = miss.record?.prNumber;
    if (!github || !repo || typeof prNumber !== "number") {
      console.warn(
        `[dispatch-gate] review miss on ${miss.recordId}: no GitHub client or PR coordinates — no action`,
      );
      return;
    }
    const me = await github.getCurrentLogin(repo);
    const mine = (await github.listReviews(repo, prNumber))
      .filter((r) => r.login === me)
      .sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""));
    const latest = mine[mine.length - 1];
    if (latest?.state === "APPROVED") {
      await github.dismissReview(
        repo,
        prNumber,
        latest.id,
        dismissMessage(miss.missing),
      );
    } else {
      // Comment-type reviews cannot be dismissed through the API.
      await github.commentOnPr(repo, prNumber, followUpComment(miss.missing));
    }
  }

  return {
    async react(miss) {
      try {
        // Only the first miss acts; a second miss (count >= 2) is final. Keyed
        // on the derived count alone: a first dev-task miss now blocks the PR
        // with a `gate:` reason, so `blocked` no longer separates the two.
        if ((miss.record?.gateMissCount ?? 0) !== 1) return;
        if (miss.phase === "review") await reactReview(miss);
        else
          retryPrompts.set(miss.recordId, buildGateRetryPrompt(miss.missing));
      } catch (err) {
        console.warn(
          `[dispatch-gate] reaction failed for ${miss.recordId}: ${String(err)} — swallowing`,
        );
      }
    },
    takeRetryPrompt(taskId) {
      const p = retryPrompts.get(taskId);
      retryPrompts.delete(taskId);
      return p;
    },
  };
}

/** The owner-routed `gh` helpers the production client runs on. */
export interface GateGhHelpers {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  ghRun: (args: string[], owner: string) => Promise<void>;
  /** Viewer login; a bot is reported as `app/<slug>` (see gh-helpers). */
  getCurrentUser: (owner: string) => Promise<string>;
}

/** REST reports an App as `<slug>[bot]`; getCurrentUser reports `app/<slug>`. */
function normalizeLogin(login: string): string {
  return login.endsWith("[bot]") ? `app/${login.slice(0, -5)}` : login;
}

/**
 * Production GitHub client over the owner-routed `gh` helpers (as patchDeps
 * and mergeDeps use), so it works under GitHub App auth and the `GH_TOKEN`
 * PAT fallback alike. Failures (e.g. a 422 on dismissal) reject; the reaction
 * swallows them.
 */
export function createGateGithubClient(gh: GateGhHelpers): GateGithubClient {
  return {
    async getCurrentLogin(repo) {
      return gh.getCurrentUser(ownerOfRepo(repo));
    },
    async listReviews(repo, prNumber) {
      const rows = await gh.ghJson<
        {
          id: number;
          state: string;
          user: { login: string } | null;
          submitted_at?: string | null;
        }[]
      >(
        ["api", `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`],
        ownerOfRepo(repo),
      );
      return rows.map((r) => ({
        id: r.id,
        state: r.state,
        login: r.user?.login ? normalizeLogin(r.user.login) : null,
        submittedAt: r.submitted_at ?? null,
      }));
    },
    async dismissReview(repo, prNumber, reviewId, message) {
      await gh.ghRun(
        [
          "api",
          "-X",
          "PUT",
          `repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/dismissals`,
          "-f",
          `message=${message}`,
        ],
        ownerOfRepo(repo),
      );
    },
    async commentOnPr(repo, prNumber, body) {
      await gh.ghRun(
        [
          "api",
          "-X",
          "POST",
          `repos/${repo}/issues/${prNumber}/comments`,
          "-f",
          `body=${body}`,
        ],
        ownerOfRepo(repo),
      );
    },
  };
}
