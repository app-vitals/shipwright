import { describe, expect, test } from "bun:test";
import {
  buildGateRetryPrompt,
  createGateReaction,
  type GateGithubClient,
  type GateGithubReview,
} from "./dispatch-gate-reaction.ts";

function fakeGithub(reviews: GateGithubReview[]) {
  const calls: string[] = [];
  const client: GateGithubClient = {
    async getCurrentLogin() {
      return "doc-bot";
    },
    async listReviews() {
      return reviews;
    },
    async dismissReview(_r, _n, id, message) {
      calls.push(`dismiss:${id}:${message}`);
    },
    async commentOnPr(_r, _n, body) {
      calls.push(`comment:${body}`);
    },
  };
  return { client, calls };
}

const record = (over = {}) => ({
  repo: "acme/x",
  prNumber: 7,
  gateMissCount: 1,
  blocked: false,
  ...over,
});
const miss = (over = {}) => ({
  phase: "review" as const,
  recordId: "pr-1",
  missing: ["acme:security-reviewer"],
  record: record(),
  ...over,
});

describe("buildGateRetryPrompt", () => {
  test("names the spec compliance check", () => {
    const p = buildGateRetryPrompt(["shipwright:spec-compliance-reviewer"]);
    expect(p).toContain("spec compliance check");
  });
  test("names the docs refresh", () => {
    expect(buildGateRetryPrompt(["shipwright:docs-refresher"])).toContain(
      "docs refresh",
    );
  });
  test("names a missing implementation dispatch", () => {
    expect(buildGateRetryPrompt(["general-purpose"])).toContain(
      "implementation dispatch (subagent general-purpose)",
    );
  });
});

describe("createGateReaction", () => {
  test("dismisses an approval, naming the missing reviewers", async () => {
    const gh = fakeGithub([
      { id: 1, state: "COMMENTED", login: "doc-bot", submittedAt: "1" },
      { id: 2, state: "APPROVED", login: "doc-bot", submittedAt: "2" },
      { id: 3, state: "APPROVED", login: "someone", submittedAt: "3" },
    ]);
    await createGateReaction({ github: gh.client }).react(miss());
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toStartWith("dismiss:2:");
    expect(gh.calls[0]).toContain("acme:security-reviewer");
  });

  test("posts one follow-up comment for a comment-type review", async () => {
    const gh = fakeGithub([
      { id: 1, state: "COMMENTED", login: "doc-bot", submittedAt: "1" },
    ]);
    await createGateReaction({ github: gh.client }).react(miss());
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toStartWith("comment:");
    expect(gh.calls[0]).toContain("re-review is queued");
  });

  test("second miss (blocked) does nothing", async () => {
    const gh = fakeGithub([
      { id: 2, state: "APPROVED", login: "doc-bot", submittedAt: "2" },
    ]);
    const r = createGateReaction({ github: gh.client });
    await r.react(
      miss({ record: record({ gateMissCount: 2, blocked: true }) }),
    );
    await r.react({
      phase: "dev-task",
      recordId: "t1",
      missing: ["shipwright:docs-refresher"],
      record: record({ gateMissCount: 2, blocked: true }),
    });
    expect(gh.calls).toEqual([]);
    expect(r.takeRetryPrompt("t1")).toBeUndefined();
  });

  test("dev-task first miss queues a one-shot retry prompt", async () => {
    const r = createGateReaction({});
    await r.react({
      phase: "dev-task",
      recordId: "t1",
      missing: ["shipwright:spec-compliance-reviewer"],
      record: record(),
    });
    expect(r.takeRetryPrompt("t1")).toContain("spec compliance check");
    expect(r.takeRetryPrompt("t1")).toBeUndefined();
  });

  test("github failure is swallowed", async () => {
    const client: GateGithubClient = {
      async getCurrentLogin() {
        throw new Error("503");
      },
      async listReviews() {
        return [];
      },
      async dismissReview() {},
      async commentOnPr() {},
    };
    await createGateReaction({ github: client }).react(miss());
  });
});
