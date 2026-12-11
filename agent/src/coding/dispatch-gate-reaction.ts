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
 * The task-store gate route owns the state transitions (pending / gateHold /
 * blocked); this module owns only the side effects around them.
 * Fail-soft: never throws into the loop.
 */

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
  /** Login of the authenticated reviewer (the agent). */
  getCurrentLogin(): Promise<string>;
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
  gateMissCount?: number | null;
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
  return (
    `[gate-retry] The previous run skipped required dispatches: ${named.join("; ")}. ` +
    "Do not redo finished work; run the missing dispatch(es) through the Agent tool, then finish the task."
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
    const me = await github.getCurrentLogin();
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
        // Only the first miss acts: a blocked record (second miss) is final.
        if (miss.record?.blocked === true) return;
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

/** Production GitHub client over the REST API (token from GH_TOKEN/GITHUB_TOKEN). */
export function createGateGithubClient(opts: {
  token: string;
  fetchFn?: typeof fetch;
}): GateGithubClient {
  const doFetch = opts.fetchFn ?? fetch;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await doFetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path} → ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  return {
    async getCurrentLogin() {
      return ((await call("GET", "/user")) as { login: string }).login;
    },
    async listReviews(repo, prNumber) {
      const rows = (await call(
        "GET",
        `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
      )) as {
        id: number;
        state: string;
        user: { login: string } | null;
        submitted_at?: string | null;
      }[];
      return rows.map((r) => ({
        id: r.id,
        state: r.state,
        login: r.user?.login ?? null,
        submittedAt: r.submitted_at ?? null,
      }));
    },
    async dismissReview(repo, prNumber, reviewId, message) {
      await call(
        "PUT",
        `/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/dismissals`,
        { message },
      );
    },
    async commentOnPr(repo, prNumber, body) {
      await call("POST", `/repos/${repo}/issues/${prNumber}/comments`, {
        body,
      });
    },
  };
}
