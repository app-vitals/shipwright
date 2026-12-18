/**
 * agent/src/coding/pr-human-friction.ts
 *
 * Pure rule for human review friction (quality recording 6.4): which GitHub
 * actors count as human, which reviews and comments Shipwright itself posted,
 * and the three counts stored on a merged PR record. No I/O.
 */

import { canonicalLogin } from "../../../plugins/shipwright/scripts/login-identity.ts";

/** The slice of a GitHub user object the rule reads. */
export interface FrictionUser {
  login: string;
  type?: string | null;
}

/** A pull request review as GitHub lists it. */
export interface FrictionReview {
  id: number;
  state: string;
  body?: string | null;
  user: FrictionUser | null;
  /** The commit SHA the review was submitted against. */
  commit_id?: string | null;
}

/** An inline review comment as GitHub lists it. */
export interface FrictionComment {
  id: number;
  body?: string | null;
  user: FrictionUser | null;
}

/** Ids Shipwright recorded when it posted its own reviews and comments. */
export interface RecordedIds {
  reviewIds: ReadonlySet<string>;
  commentIds: ReadonlySet<string>;
}

export interface HumanFrictionCounts {
  humanReviewComments: number;
  humanChangeRequests: number;
  approvalsDismissed: number;
}

/**
 * True for a person: not a Bot/app account, not a `[bot]` login, not the
 * agent's own login. A missing user (deleted account) is not human.
 */
export function isHumanActor(
  user: FrictionUser | null | undefined,
  agentLogin: string,
): boolean {
  if (!user?.login) return false;
  if (user.type === "Bot") return false;
  if (user.login.trim().endsWith("[bot]")) return false;
  return canonicalLogin(user.login) !== canonicalLogin(agentLogin);
}

const hasBody = (body: string | null | undefined): boolean =>
  (body ?? "").trim() !== "";

/**
 * Count human friction on one PR. Comments are inline comments plus non-empty
 * review bodies; change requests are CHANGES_REQUESTED reviews; dismissed
 * approvals are DISMISSED reviews (GitHub reports a dismissed review only as
 * DISMISSED). Anything Shipwright recorded by id, and every non-human actor,
 * is left out.
 */
export function countHumanFriction(input: {
  reviews: readonly FrictionReview[];
  comments: readonly FrictionComment[];
  recorded: RecordedIds;
  /** The agent's runtime GitHub login (any form; compared canonically). */
  agentLogin: string;
}): HumanFrictionCounts {
  const { recorded, agentLogin } = input;
  let humanReviewComments = 0;
  let humanChangeRequests = 0;
  let approvalsDismissed = 0;

  for (const c of input.comments) {
    if (recorded.commentIds.has(String(c.id))) continue;
    if (!isHumanActor(c.user, agentLogin)) continue;
    humanReviewComments += 1;
  }
  for (const r of input.reviews) {
    if (recorded.reviewIds.has(String(r.id))) continue;
    if (!isHumanActor(r.user, agentLogin)) continue;
    if (hasBody(r.body)) humanReviewComments += 1;
    if (r.state === "CHANGES_REQUESTED") humanChangeRequests += 1;
    else if (r.state === "DISMISSED") approvalsDismissed += 1;
  }
  return { humanReviewComments, humanChangeRequests, approvalsDismissed };
}
