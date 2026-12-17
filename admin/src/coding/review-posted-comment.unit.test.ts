import { describe, expect, it } from "bun:test";
import {
  type ReviewPassRecord,
  scorePostedComment,
  selectReviewPass,
} from "./review-posted-comment.ts";

const CR = "shipwright:code-reviewer";
const SEC = "security:reviewer";
const pass = (extra: Partial<ReviewPassRecord> = {}): ReviewPassRecord => ({
  commitSha: "abc",
  verdict: "COMMENT",
  outcomes: [{ reviewerType: CR, model: "opus" }],
  findings: [],
  ...extra,
});
const agent = (name: string, model: string | null = null) => ({
  kind: "agent",
  name,
  invocations: 1,
  model,
});
const flagChecks = (s: ReturnType<typeof scorePostedComment>) =>
  s.flags.map((f) => f.check);

describe("selectReviewPass", () => {
  const a = pass({ commitSha: "a" });
  const b = pass({ commitSha: "b" });
  it("prefers the reviewed commit, else the latest", () => {
    expect(selectReviewPass([a, b], "a")).toBe(a);
    expect(selectReviewPass([a, b], "zzz")).toBe(b);
    expect(selectReviewPass([a, b])).toBe(b);
    expect(selectReviewPass([])).toBeNull();
  });
});

describe("scorePostedComment from review-pass records", () => {
  it("reads 'ran' for a complete pass; body-text parts unmeasured", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR],
      usage: [agent(CR, "sonnet")],
      pass: pass({
        findings: [
          { reviewers: [CR], posted: true, commentId: "1" },
          { reviewers: [CR], posted: false, commentId: null },
        ],
      }),
    });
    expect(s.comment.status).toBe("ran");
    expect(s).toMatchObject({
      posted: true,
      adherent: true,
      findingCount: 1,
      verdict: { status: "unmeasured", label: "COMMENT" },
      roster: { status: "unmeasured" },
      risk: { status: "unmeasured" },
    });
    expect(s.reviewers[0]).toMatchObject({
      model: "sonnet",
      modelSource: "telemetry",
      findings: 1,
    });
  });

  it("a staged pass (findings recorded posted: false) is not flagged for comment ids", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR],
      usage: [agent(CR)],
      pass: pass({
        findings: [
          { reviewers: [CR], posted: false, commentId: null },
          { reviewers: [CR], posted: false, commentId: null },
        ],
      }),
    });
    expect(flagChecks(s)).not.toContain("commentId");
    expect(s).toMatchObject({ adherent: true, findingCount: 0 });
  });

  it("no recorded pass is unmeasured", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR],
      usage: [],
      pass: null,
    });
    expect(s).toMatchObject({
      posted: false,
      adherent: null,
      findingCount: null,
      comment: { status: "unmeasured" },
    });
  });

  it("flags a missing verdict", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR],
      usage: [],
      pass: pass({ verdict: "" }),
    });
    expect(flagChecks(s)).toEqual(["verdict"]);
    expect(s.comment.status).toBe("flagged");
  });

  it("flags configured reviewers with no outcome; model falls back to pass", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR, SEC],
      usage: [],
      pass: pass(),
    });
    expect(s.mode).toBe("multi");
    expect(flagChecks(s)).toEqual(["reviewers"]);
    expect(s.reviewers[0]).toMatchObject({
      model: "opus",
      modelSource: "pass",
    });
    expect(s.reviewers[1]).toMatchObject({ model: null, dispatched: false });
  });

  it("flags posted findings without a comment id", () => {
    const s = scorePostedComment({
      reviewerTypes: [CR],
      usage: [],
      pass: pass({ findings: [{ reviewers: [CR], posted: true }] }),
    });
    expect(flagChecks(s)).toEqual(["commentId"]);
    expect(s.adherent).toBe(false);
  });
});
