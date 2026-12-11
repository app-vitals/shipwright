import { describe, expect, it } from "bun:test";
import {
  parsePostedBody,
  reportedBy,
  scorePostedComment,
  type PostedReview,
} from "./review-posted-comment.ts";

const ROSTER = `Reviewers:
- shipwright:code-reviewer (sonnet, no findings)
- security:reviewer (opus, 1 finding)`;
const RISK = "Risk: Low - small change\n\n<details>\n</details>";

const review = (
  body: string,
  extra: Partial<PostedReview> = {},
): PostedReview => ({
  body,
  state: "COMMENTED",
  comments: [],
  ...extra,
});
const agent = (name: string, model: string | null = null) => ({
  kind: "agent",
  name,
  invocations: 1,
  model,
});
const MULTI = ["shipwright:code-reviewer", "security:reviewer"];
const checks = (s: ReturnType<typeof scorePostedComment>) =>
  s.flags.map((f) => f.check);

describe("parsePostedBody", () => {
  it("parses verdict, roster and risk", () => {
    const p = parsePostedBody(`Verdict: APPROVE - ok\n${RISK}\n\n${ROSTER}\n`);
    expect(p.verdict).toBe("APPROVE");
    expect(p.hasRisk).toBe(true);
    expect(p.roster).toEqual([
      { type: "shipwright:code-reviewer", model: "sonnet", findings: 0 },
      { type: "security:reviewer", model: "opus", findings: 1 },
    ]);
  });
  it("returns nulls when absent; verdict must lead", () => {
    const p = parsePostedBody("Looks fine.\nVerdict: APPROVE");
    expect(p).toEqual({ verdict: null, roster: null, hasRisk: false });
  });
  it("reportedBy reads the final line", () => {
    expect(reportedBy("x\nReported by: a:b, c:d")).toEqual(["a:b", "c:d"]);
    expect(reportedBy("x")).toEqual([]);
  });
});

describe("scorePostedComment flags each gap separately", () => {
  it("missing Verdict lead-in", () => {
    const s = scorePostedComment({
      reviewerTypes: ["shipwright:code-reviewer"],
      usage: [],
      posted: review("All good, merging."),
    });
    expect(checks(s)).toEqual(["verdict"]);
    expect(s.verdict.status).toBe("missing");
    expect(s.adherent).toBe(false);
  });
  it("verdict contradicting an APPROVED review state", () => {
    const s = scorePostedComment({
      reviewerTypes: ["a:b"],
      usage: [],
      posted: review("Verdict: COMMENT - x", { state: "APPROVED" }),
    });
    expect(s.verdict.status).toBe("flagged");
  });
  it("missing roster block (multi-reviewer)", () => {
    const s = scorePostedComment({
      reviewerTypes: MULTI,
      usage: [],
      posted: review("Verdict: COMMENT - x"),
    });
    expect(checks(s)).toEqual(["roster"]);
    expect(s.roster).toEqual({ status: "missing", missing: MULTI });
  });
  it("roster lacking a configured reviewer", () => {
    const s = scorePostedComment({
      reviewerTypes: MULTI,
      usage: [],
      posted: review(
        "Verdict: COMMENT - x\n\nReviewers:\n- security:reviewer (opus, 1 finding)",
      ),
    });
    expect(s.roster).toEqual({
      status: "flagged",
      missing: ["shipwright:code-reviewer"],
    });
  });
  it("missing risk line when RISK_RATING set and APPROVE", () => {
    const s = scorePostedComment({
      reviewerTypes: ["a:b"],
      usage: [],
      posted: review("Verdict: APPROVE - ok", { riskRatingSet: true }),
    });
    expect(checks(s)).toEqual(["risk"]);
    expect(s.risk.status).toBe("missing");
  });
  it("risk not expected on COMMENT, when unset, or unmeasured when unknown", () => {
    const base = { reviewerTypes: ["a:b"], usage: [] };
    expect(
      scorePostedComment({
        ...base,
        posted: review("Verdict: COMMENT - x", { riskRatingSet: true }),
      }).risk.status,
    ).toBe("n/a");
    expect(
      scorePostedComment({
        ...base,
        posted: review("Verdict: APPROVE - x", { riskRatingSet: false }),
      }).risk.status,
    ).toBe("n/a");
    expect(
      scorePostedComment({ ...base, posted: review("Verdict: APPROVE - x") })
        .risk.status,
    ).toBe("unmeasured");
  });
  it("a complete multi-reviewer body is adherent", () => {
    const s = scorePostedComment({
      reviewerTypes: MULTI,
      usage: [],
      posted: review(`Verdict: APPROVE - ok\n${RISK}\n\n${ROSTER}`, {
        riskRatingSet: true,
      }),
    });
    expect(s.flags).toEqual([]);
    expect(s.adherent).toBe(true);
    expect(s.roster.status).toBe("ok");
  });
  it("no posted review leaves comment checks unmeasured", () => {
    const s = scorePostedComment({
      reviewerTypes: MULTI,
      usage: [],
      posted: null,
    });
    expect(s.posted).toBe(false);
    expect(s.adherent).toBeNull();
    expect(s.roster.status).toBe("unmeasured");
  });
});

describe("reviewer identity, model and findings", () => {
  it("single reviewer: type + model from telemetry, no roster block needed", () => {
    const s = scorePostedComment({
      reviewerTypes: ["shipwright:code-reviewer"],
      usage: [agent("shipwright:code-reviewer", "claude-sonnet-5-5")],
      posted: review("Verdict: COMMENT - x", {
        comments: [{ body: "a" }, { body: "b" }],
      }),
    });
    expect(s.mode).toBe("single");
    expect(s.roster.status).toBe("n/a");
    expect(s.adherent).toBe(true);
    expect(s.reviewers).toEqual([
      {
        type: "shipwright:code-reviewer",
        model: "claude-sonnet-5-5",
        modelSource: "telemetry",
        dispatched: true,
        findings: 2,
      },
    ]);
    expect(s.findingCount).toBe(2);
  });
  it("multi reviewer: findings attributed by Reported by; roster model is fallback", () => {
    const s = scorePostedComment({
      reviewerTypes: MULTI,
      usage: [agent("shipwright:code-reviewer", "sonnet")],
      posted: review(`Verdict: COMMENT - x\n\n${ROSTER}`, {
        comments: [
          { body: "f1\nReported by: security:reviewer" },
          {
            body: "f2\nReported by: shipwright:code-reviewer, security:reviewer",
          },
        ],
      }),
    });
    const [a, b] = s.reviewers;
    expect(a).toMatchObject({
      model: "sonnet",
      modelSource: "telemetry",
      findings: 1,
    });
    expect(b).toMatchObject({
      model: "opus",
      modelSource: "roster",
      dispatched: false,
      findings: 2,
    });
  });
});
