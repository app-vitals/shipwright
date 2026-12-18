/**
 * agent/src/coding/pr-human-friction.unit.test.ts
 *
 * The human-actor and exclusion rule for human review friction counts.
 */

import { describe, expect, test } from "bun:test";
import {
  countHumanFriction,
  type FrictionComment,
  type FrictionReview,
  isHumanActor,
} from "./pr-human-friction.ts";

const human = { login: "alice", type: "User" };
const none = { reviewIds: new Set<string>(), commentIds: new Set<string>() };

const review = (over: Partial<FrictionReview>): FrictionReview => ({
  id: 1,
  state: "COMMENTED",
  body: "",
  user: human,
  ...over,
});
const comment = (over: Partial<FrictionComment>): FrictionComment => ({
  id: 100,
  body: "nit",
  user: human,
  ...over,
});

describe("isHumanActor", () => {
  const agents = "agent-login";
  test("a plain user is human", () => {
    expect(isHumanActor(human, agents)).toBe(true);
  });
  test("Bot type, [bot] suffix and a missing user are not", () => {
    expect(isHumanActor({ login: "x", type: "Bot" }, agents)).toBe(false);
    expect(isHumanActor({ login: "ci[bot]", type: "User" }, agents)).toBe(
      false,
    );
    expect(isHumanActor(null, agents)).toBe(false);
  });
  test("a agent's own login is not, in any login form", () => {
    expect(isHumanActor({ login: "Agent-Login", type: "User" }, agents)).toBe(
      false,
    );
    expect(
      isHumanActor({ login: "app/agent-login", type: "User" }, agents),
    ).toBe(false);
  });
});

describe("countHumanFriction", () => {
  test("counts inline comments, non-empty review bodies, change requests and dismissals", () => {
    const counts = countHumanFriction({
      reviews: [
        review({ id: 1, state: "CHANGES_REQUESTED", body: "please fix" }),
        review({ id: 2, state: "DISMISSED", body: "" }),
        review({ id: 3, state: "APPROVED", body: "" }),
      ],
      comments: [comment({ id: 10 }), comment({ id: 11 })],
      recorded: none,
      agentLogin: "the-agent",
    });
    expect(counts).toEqual({
      humanReviewComments: 3,
      humanChangeRequests: 1,
      approvalsDismissed: 1,
    });
  });

  test("recorded ids are excluded even under a human login", () => {
    const counts = countHumanFriction({
      reviews: [
        review({ id: 7, state: "CHANGES_REQUESTED", body: "mine" }),
        review({ id: 8, state: "DISMISSED" }),
      ],
      comments: [comment({ id: 10 }), comment({ id: 11 })],
      recorded: {
        reviewIds: new Set(["7", "8"]),
        commentIds: new Set(["10"]),
      },
      agentLogin: "the-agent",
    });
    expect(counts).toEqual({
      humanReviewComments: 1,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
    });
  });

  test("bots, apps and agent's own logins are never counted", () => {
    const agents = "agent-login";
    const counts = countHumanFriction({
      reviews: [
        review({
          id: 1,
          state: "CHANGES_REQUESTED",
          body: "x",
          user: { login: "bot", type: "Bot" },
        }),
        review({
          id: 2,
          state: "CHANGES_REQUESTED",
          body: "x",
          user: { login: "agent-login", type: "User" },
        }),
      ],
      comments: [
        comment({ user: { login: "dep[bot]", type: "User" } }),
        comment({ id: 2, user: { login: "agent-login", type: "User" } }),
      ],
      recorded: none,
      agentLogin: agents,
    });
    expect(counts).toEqual({
      humanReviewComments: 0,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
    });
  });

  test("no reviews gives zeros", () => {
    expect(
      countHumanFriction({
        reviews: [],
        comments: [],
        recorded: none,
        agentLogin: "the-agent",
      }),
    ).toEqual({
      humanReviewComments: 0,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
    });
  });
});
