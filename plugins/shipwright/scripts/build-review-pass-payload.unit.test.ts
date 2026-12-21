// Unit tests for build-review-pass-payload.ts — pure logic, no I/O.

import { describe, expect, it } from "bun:test";
import {
  buildReviewPassPayload,
  type PassFinding,
  type PassPayloadInput,
} from "./build-review-pass-payload";

const CR = "shipwright:code-reviewer";
const SEC = "security:reviewer";

const resp = (n: number) =>
  JSON.stringify({
    findings: Array.from({ length: n }, (_, i) => ({ title: `f${i}` })),
  });

const finding = (over: Partial<PassFinding> = {}): PassFinding => ({
  title: "Token compared with ==",
  file: "src/auth.ts",
  line: 12,
  sources: [CR],
  posted: true,
  substantiated: null,
  ...over,
});

const base = (over: Partial<PassPayloadInput> = {}): PassPayloadInput => ({
  commitSha: "abc123",
  verdict: "COMMENT",
  reviewers: [CR],
  fallbackModel: "sonnet",
  responses: { [CR]: resp(1) },
  verifierRan: false,
  findings: [finding()],
  postedComments: [{ id: 2400012345, path: "src/auth.ts", line: 12 }],
  ...over,
});

describe("buildReviewPassPayload", () => {
  it("single reviewer: one outcome, one unverified posted finding with comment id", () => {
    const p = buildReviewPassPayload(base());
    expect(p).toEqual({
      commitSha: "abc123",
      verdict: "COMMENT",
      totalFindings: 1,
      outcomes: [
        {
          reviewerType: CR,
          model: "sonnet",
          returnedCount: 1,
          survivedCount: 1,
          postedCount: 1,
        },
      ],
      findings: [
        {
          reviewers: [CR],
          verification: "unverified",
          posted: true,
          file: "src/auth.ts",
          line: 12,
          title: "Token compared with ==",
          commentId: "2400012345",
        },
      ],
    });
  });

  it("multi-reviewer: per-reviewer outcomes with entry models, zero counts as 0", () => {
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, `${SEC}@opus`],
        responses: { [CR]: resp(0), [SEC]: resp(2) },
        verifierRan: true,
        findings: [
          finding({ sources: [SEC], substantiated: true }),
          finding({
            title: "Other",
            file: "b.ts",
            line: 3,
            sources: [SEC],
            posted: false,
            substantiated: true,
          }),
        ],
        postedComments: [{ id: 7, path: "src/auth.ts", line: 12 }],
      }),
    );
    expect(p.outcomes).toEqual([
      {
        reviewerType: CR,
        model: "sonnet",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
      {
        reviewerType: SEC,
        model: "opus",
        returnedCount: 2,
        survivedCount: 2,
        postedCount: 1,
      },
    ]);
    expect(p.totalFindings).toBe(2);
    expect(p.findings.map((f) => f.verification)).toEqual([
      "verified",
      "verified",
    ]);
    expect(p.findings[1]?.commentId).toBeNull();
    expect(p.findings[1]?.posted).toBe(false);
  });

  it("shared finding lists every reporting reviewer and counts for each", () => {
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, SEC],
        responses: { [CR]: resp(1), [SEC]: resp(1) },
        verifierRan: true,
        findings: [finding({ sources: [CR, SEC], substantiated: true })],
      }),
    );
    expect(p.findings).toHaveLength(1);
    expect(p.findings[0]?.reviewers).toEqual([CR, SEC]);
    expect(p.outcomes.map((o) => o.postedCount)).toEqual([1, 1]);
    expect(p.outcomes.map((o) => o.survivedCount)).toEqual([1, 1]);
  });

  it("verifier-dropped finding is recorded dropped, not counted as survived or total", () => {
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, SEC],
        responses: { [CR]: resp(2), [SEC]: resp(0) },
        verifierRan: true,
        findings: [
          finding({ substantiated: true }),
          finding({
            title: "Bad",
            file: "x.ts",
            line: 1,
            posted: true,
            substantiated: false,
          }),
        ],
        postedComments: [
          { id: 1, path: "src/auth.ts", line: 12 },
          { id: 2, path: "x.ts", line: 1 },
        ],
      }),
    );
    expect(p.totalFindings).toBe(1);
    expect(p.outcomes[0]).toMatchObject({
      returnedCount: 2,
      survivedCount: 1,
      postedCount: 1,
    });
    const dropped = p.findings.find((f) => f.title === "Bad");
    expect(dropped).toMatchObject({
      verification: "dropped",
      posted: false,
      commentId: null,
    });
  });

  it("verifier skipped or failed yields unverified for every finding", () => {
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, SEC],
        responses: { [CR]: resp(1), [SEC]: resp(1) },
        verifierRan: false,
        findings: [finding({ sources: [CR, SEC], substantiated: false })],
      }),
    );
    expect(p.findings[0]?.verification).toBe("unverified");
    expect(p.totalFindings).toBe(1);
  });

  it("returned is counted over merged findings, so survived never exceeds it", () => {
    // Reviewer responses are missing or malformed, yet findings name both
    // reviewers: the raw response must not decide the count.
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, SEC],
        responses: { [CR]: "not json", [SEC]: null },
        verifierRan: true,
        findings: [
          finding({ sources: [CR, SEC], substantiated: true }),
          finding({ title: "Dropped", sources: [CR], substantiated: false }),
        ],
      }),
    );
    expect(p.outcomes.map((o) => [o.returnedCount, o.survivedCount])).toEqual([
      [2, 1],
      [1, 1],
    ]);
    for (const o of p.outcomes) {
      expect(o.survivedCount).toBeLessThanOrEqual(o.returnedCount);
    }
  });

  it("a reviewer with no findings records zero returned", () => {
    const p = buildReviewPassPayload(
      base({ reviewers: [CR, SEC], findings: [], postedComments: [] }),
    );
    expect(p.outcomes.map((o) => o.returnedCount)).toEqual([0, 0]);
    expect(p.totalFindings).toBe(0);
  });

  it("uses reviewCycle only when no commitSha is given; null line stays null", () => {
    const p = buildReviewPassPayload(
      base({
        commitSha: undefined,
        reviewCycle: 2,
        findings: [finding({ line: null, file: null })],
      }),
    );
    expect(p.commitSha).toBeUndefined();
    expect(p.reviewCycle).toBe(2);
    expect(p.findings[0]?.commentId).toBeNull();
    expect(p.findings[0]?.line).toBeNull();
  });

  it("does not reuse one posted comment for two findings", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [finding(), finding({ title: "Second" })],
      }),
    );
    expect(p.findings.map((f) => f.commentId)).toEqual(["2400012345", null]);
  });

  it("dedupes configured reviewers and strips @model from types", () => {
    const p = buildReviewPassPayload(
      base({ reviewers: [`${CR}@opus`, CR], findings: [], postedComments: [] }),
    );
    expect(p.outcomes).toHaveLength(1);
    expect(p.outcomes[0]).toMatchObject({ reviewerType: CR, model: "opus" });
  });

  it("staged review: every finding unposted with no comment id, originals kept", () => {
    const p = buildReviewPassPayload(
      base({
        staged: true,
        postedComments: [],
        rewritten: [
          { kind: "comment", path: "src/auth.ts", line: 12, original: "orig" },
        ],
      }),
    );
    expect(p.findings).toHaveLength(1);
    expect(p.findings[0]).toMatchObject({
      posted: false,
      commentId: null,
      originalText: "orig",
    });
    expect(p.outcomes[0]).toMatchObject({ returnedCount: 1, postedCount: 0 });
    expect(p.totalFindings).toBe(1);
    expect("staged" in p).toBe(false);
  });

  describe("originalText", () => {
    const SECRET = "const key = privateRepo.secretKey; // copied";
    const rew = (over = {}) => ({
      kind: "comment" as const,
      path: "src/auth.ts",
      line: 12,
      original: SECRET,
      ...over,
    });

    it("carries a rewritten comment's original onto the matching finding", () => {
      const p = buildReviewPassPayload(base({ rewritten: [rew()] }));
      expect(p.findings[0]?.originalText).toBe(SECRET);
    });

    it("pairs a comment original by file and line, not by position", () => {
      const p = buildReviewPassPayload(
        base({
          findings: [
            finding(),
            finding({ title: "Second", file: "src/other.ts", line: 40 }),
          ],
          postedComments: [],
          rewritten: [rew({ path: "src/other.ts", line: 40 })],
        }),
      );
      expect(p.findings[0]?.originalText).toBeUndefined();
      expect(p.findings[1]?.originalText).toBe(SECRET);
    });

    it("accepts originalText set directly on a finding", () => {
      const p = buildReviewPassPayload(
        base({ findings: [finding({ originalText: SECRET })] }),
      );
      expect(p.findings[0]?.originalText).toBe(SECRET);
    });

    it("omits originalText when nothing was rewritten", () => {
      const p = buildReviewPassPayload(base());
      expect(p.findings[0]?.originalText).toBeUndefined();
      expect("originalText" in (p.findings[0] ?? {})).toBe(false);
    });

    it("attaches a body rewrite to a finding folded into the body", () => {
      const p = buildReviewPassPayload(
        base({
          findings: [
            finding(),
            finding({ title: "Folded", file: null, line: null }),
          ],
          rewritten: [{ kind: "body", original: SECRET }],
        }),
      );
      expect(p.findings[0]?.originalText).toBeUndefined();
      expect(p.findings[1]?.originalText).toBe(SECRET);
    });

    it("does not drop an original that matches no finding", () => {
      const p = buildReviewPassPayload(
        base({ rewritten: [rew({ path: "other.ts", line: 99 })] }),
      );
      expect(p.findings.map((f) => f.originalText)).toEqual([SECRET]);
    });

    it("never puts originalText on outcomes", () => {
      const p = buildReviewPassPayload(base({ rewritten: [rew()] }));
      expect(JSON.stringify(p.outcomes)).not.toContain(SECRET);
    });
  });
});

describe("buildReviewPassPayload sibling usage (review-siblings-safe-rollout-2.1)", () => {
  it("emits siblingsRelied per finding, deduped in order", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [finding({ siblingsRelied: ["org/b", "org/a", "org/b"] })],
      }),
    );
    expect(p.findings[0]?.siblingsRelied).toEqual(["org/b", "org/a"]);
  });

  it("omits siblingsRelied when absent or empty", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [finding(), finding({ file: "b.ts", siblingsRelied: [] })],
      }),
    );
    for (const f of p.findings) expect("siblingsRelied" in f).toBe(false);
  });

  it("emits siblingsOpened on the matching outcome only", () => {
    const p = buildReviewPassPayload(
      base({
        reviewers: [CR, SEC],
        findings: [finding({ sources: [CR, SEC] })],
        siblingsOpened: { [CR]: ["org/x", "org/x", "org/y"], [SEC]: [] },
      }),
    );
    expect(p.outcomes[0]?.siblingsOpened).toEqual(["org/x", "org/y"]);
    expect("siblingsOpened" in (p.outcomes[1] ?? {})).toBe(false);
  });

  it("omits siblingsOpened everywhere when the input has none", () => {
    const p = buildReviewPassPayload(base());
    expect(JSON.stringify(p)).not.toContain("siblings");
  });
});

describe("buildReviewPassPayload held sibling findings (review-siblings-safe-rollout-2.5)", () => {
  it("records a held finding advisory, not posted, with its siblings and no comment id", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [
          finding({ advisory: true, posted: false, siblingsRelied: ["org/a"] }),
        ],
      }),
    );
    const f = p.findings[0];
    expect(f?.advisory).toBe(true);
    expect(f?.posted).toBe(false);
    expect(f?.commentId).toBeNull();
    expect(f?.siblingsRelied).toEqual(["org/a"]);
    expect(p.outcomes[0]?.postedCount).toBe(0);
  });

  it("never posts an advisory finding even if the caller marks it posted", () => {
    const p = buildReviewPassPayload(
      base({ findings: [finding({ advisory: true, posted: true })] }),
    );
    expect(p.findings[0]?.posted).toBe(false);
    expect(p.findings[0]?.commentId).toBeNull();
  });

  it("does not let a held finding take a posted comment from a posted one", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [
          finding({ advisory: true, posted: false }),
          finding({ title: "other" }),
        ],
      }),
    );
    expect(p.findings[0]?.commentId).toBeNull();
    expect(p.findings[1]?.commentId).toBe("2400012345");
  });

  it("enforce: a normal posted finding keeps siblingsRelied and has no advisory marker", () => {
    const p = buildReviewPassPayload(
      base({ findings: [finding({ siblingsRelied: ["org/a"] })] }),
    );
    expect(p.findings[0]?.posted).toBe(true);
    expect("advisory" in (p.findings[0] ?? {})).toBe(false);
    expect(p.findings[0]?.siblingsRelied).toEqual(["org/a"]);
  });
});

describe("buildReviewPassPayload scan record (review-siblings-safe-rollout-2.6)", () => {
  it("maps scan status, reason and duration onto the pass", () => {
    const p = buildReviewPassPayload(
      base({
        scan: { status: "held", reason: "timeout", durationMs: 30012.4 },
      }),
    );
    expect(p.privateScanStatus).toBe("held");
    expect(p.privateScanReason).toBe("timeout");
    expect(p.privateScanDurationMs).toBe(30012);
  });

  it("omits the scan fields when the scan did not run or fields are invalid", () => {
    const p = buildReviewPassPayload(
      base({ scan: { status: "", reason: null, durationMs: -1 } }),
    );
    expect("privateScanStatus" in p).toBe(false);
    expect("privateScanReason" in p).toBe(false);
    expect("privateScanDurationMs" in p).toBe(false);
    expect("privateScanStatus" in buildReviewPassPayload(base())).toBe(false);
  });

  it("a scan-held finding keeps its original and is never posted", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [finding({ advisory: true, posted: false })],
        rewritten: [
          {
            kind: "comment",
            path: "src/a.ts",
            line: 10,
            original: "private detail",
          },
        ],
      }),
    );
    expect(p.findings[0]?.advisory).toBe(true);
    expect(p.findings[0]?.posted).toBe(false);
    expect(p.findings[0]?.originalText).toBe("private detail");
  });

  it("passes severity, category and confidence through to the finding row", () => {
    const p = buildReviewPassPayload(
      base({
        findings: [
          finding({
            severity: "critical",
            category: "security",
            confidence: 92,
          }),
        ],
      }),
    );
    expect(p.findings[0]).toMatchObject({
      severity: "critical",
      category: "security",
      confidence: 92,
    });
  });

  it("omits severity, category and confidence when the finding has none", () => {
    const f = buildReviewPassPayload(base()).findings[0];
    expect(f).not.toHaveProperty("severity");
    expect(f).not.toHaveProperty("category");
    expect(f).not.toHaveProperty("confidence");
  });

  it("passes the merged values (highest severity, highest confidence, kept category) as given", () => {
    // The merge step (multi-reviewer.md) hands one merged finding: the
    // critical member's category and the group's maximum confidence.
    const merged = finding({
      sources: [CR, SEC],
      severity: "critical",
      category: "security",
      confidence: 95,
    });
    const row = buildReviewPassPayload(
      base({ reviewers: [CR, SEC], findings: [merged] }),
    ).findings[0];
    expect(row).toMatchObject({
      reviewers: [CR, SEC],
      severity: "critical",
      category: "security",
      confidence: 95,
    });
  });

  it("records them on a held advisory finding too", () => {
    const row = buildReviewPassPayload(
      base({
        findings: [
          finding({
            advisory: true,
            posted: false,
            severity: "important",
            category: "design",
            confidence: 70,
          }),
        ],
      }),
    ).findings[0];
    expect(row).toMatchObject({
      advisory: true,
      posted: false,
      severity: "important",
      category: "design",
      confidence: 70,
    });
  });

  it("drops an out-of-range or non-string value rather than sending it", () => {
    const row = buildReviewPassPayload(
      base({
        findings: [
          finding({
            severity: "blocker" as never,
            category: "  " as never,
            confidence: 250 as never,
          }),
        ],
      }),
    ).findings[0];
    expect(row).not.toHaveProperty("severity");
    expect(row).not.toHaveProperty("category");
    expect(row).not.toHaveProperty("confidence");
  });

  it("truncates an over-long category to 100 chars and rounds a fractional confidence", () => {
    const row = buildReviewPassPayload(
      base({
        findings: [finding({ category: "x".repeat(150), confidence: 87.6 })],
      }),
    ).findings[0];
    expect(row?.category).toHaveLength(100);
    expect(row?.category).toBe("x".repeat(100));
    expect(row?.confidence).toBe(88);
  });

  it("keeps the 0 and 100 confidence bounds", () => {
    const at = (confidence: number) =>
      buildReviewPassPayload(base({ findings: [finding({ confidence })] }))
        .findings[0]?.confidence;
    expect(at(0)).toBe(0);
    expect(at(100)).toBe(100);
  });

  it("omits a negative or above-100 confidence", () => {
    for (const confidence of [-1, 100.4]) {
      const row = buildReviewPassPayload(
        base({ findings: [finding({ confidence })] }),
      ).findings[0];
      expect(row).not.toHaveProperty("confidence");
    }
  });

  it("maps a posted comment's thread id onto its finding", () => {
    const row = buildReviewPassPayload(
      base({
        postedComments: [
          {
            id: 2400012345,
            path: "src/auth.ts",
            line: 12,
            threadId: "PRRT_x1",
          },
        ],
      }),
    ).findings[0];
    expect(row?.commentId).toBe("2400012345");
    expect(row?.threadId).toBe("PRRT_x1");
  });

  it("omits threadId when the comment has none (failed GraphQL read)", () => {
    const row = buildReviewPassPayload(base()).findings[0];
    expect(row).not.toHaveProperty("threadId");
  });

  it("gives a body finding, an unposted finding and a staged finding no threadId", () => {
    const comments = [
      { id: 1, path: "src/auth.ts", line: 12, threadId: "PRRT_x1" },
    ];
    const p = buildReviewPassPayload(
      base({
        postedComments: comments,
        findings: [
          finding({ file: null, line: null }),
          finding({ posted: false }),
        ],
      }),
    );
    for (const f of p.findings) expect(f).not.toHaveProperty("threadId");
    const staged = buildReviewPassPayload(
      base({ postedComments: comments, staged: true }),
    ).findings[0];
    expect(staged).not.toHaveProperty("threadId");
  });

  it("ignores a blank thread id", () => {
    const row = buildReviewPassPayload(
      base({
        postedComments: [
          { id: 1, path: "src/auth.ts", line: 12, threadId: "  " },
        ],
      }),
    ).findings[0];
    expect(row).not.toHaveProperty("threadId");
  });

  it("passes criteriaCoverage through, including no_task", () => {
    for (const criteriaCoverage of ["named", "not_named", "no_task"] as const) {
      const row = buildReviewPassPayload(
        base({ findings: [finding({ criteriaCoverage })] }),
      ).findings[0];
      expect(row?.criteriaCoverage).toBe(criteriaCoverage);
    }
  });

  it("omits criteriaCoverage when absent, null or not one of the three values", () => {
    for (const v of [undefined, null, "maybe", "", 3]) {
      const row = buildReviewPassPayload(
        base({ findings: [finding({ criteriaCoverage: v as never })] }),
      ).findings[0];
      expect(row).not.toHaveProperty("criteriaCoverage");
    }
  });

  it("records no_task on every finding when the PR has no linked task, even without a verifier", () => {
    const p = buildReviewPassPayload(
      base({
        linkedTask: false,
        verifierRan: false,
        findings: [
          finding(),
          finding({ title: "B", criteriaCoverage: "named" }),
        ],
      }),
    );
    expect(p.findings[0]?.criteriaCoverage).toBe("no_task");
    expect(p.findings[1]?.criteriaCoverage).toBe("named");
  });

  it("leaves criteriaCoverage out when a task is linked and nothing was judged", () => {
    for (const linkedTask of [true, undefined]) {
      const row = buildReviewPassPayload(base({ linkedTask })).findings[0];
      expect(row).not.toHaveProperty("criteriaCoverage");
    }
  });
});

describe("siblingMode", () => {
  it("is passed through when set and omitted otherwise", () => {
    expect(
      buildReviewPassPayload(base({ siblingMode: "enforce" })).siblingMode,
    ).toBe("enforce");
    expect("siblingMode" in buildReviewPassPayload(base())).toBe(false);
    expect(
      "siblingMode" in buildReviewPassPayload(base({ siblingMode: " " })),
    ).toBe(false);
  });
});
