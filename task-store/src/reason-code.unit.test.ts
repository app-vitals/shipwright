import { describe, expect, it } from "bun:test";
import {
  categoryFor,
  classifyBlockReason,
  deriveReasonCode,
  GENERIC_REASON_CODES,
  REASON_CATEGORIES,
  parseMainRedGroupKey,
  resolverFor,
  SEEDED_REASON_CODES,
} from "./reason-code";

describe("deriveReasonCode", () => {
  it("has 45 pattern rows and 9 generic codes", () => {
    expect(SEEDED_REASON_CODES.length).toBe(45);
    expect(Object.keys(GENERIC_REASON_CODES).length).toBe(9);
  });

  for (const row of SEEDED_REASON_CODES) {
    it(`maps the ${row.code} sample to ${row.code}`, () => {
      expect(deriveReasonCode(row.sample)).toBe(row.code);
    });
  }

  it("takes the first row when two match", () => {
    expect(
      deriveReasonCode("main_red: x @ y is failing z — Post-merge CI failed"),
    ).toBe("main_red");
    expect(deriveReasonCode("Squash merge failed — merge-conflict")).toBe(
      "squash_merge_failed",
    );
  });

  it("is case-sensitive", () => {
    expect(deriveReasonCode("MAIN_RED: x @ y is failing z")).toBe(
      "unclassified",
    );
    expect(deriveReasonCode("post-merge ci failed")).toBe("unclassified");
  });

  it("classifies a reason-bearing skip auto-block as skip_spin", () => {
    expect(
      deriveReasonCode("Auto-blocked after 3 consecutive skips: no-progress"),
    ).toBe("skip_spin");
  });

  it("requires the prefix, not just the substring, for prefixed rows", () => {
    expect(deriveReasonCode("note: main_red: x")).toBe("unclassified");
    expect(deriveReasonCode("Auto-blocked after 3 retries")).toBe(
      "unclassified",
    );
    expect(deriveReasonCode("x Auto-blocked after 3 consecutive skips")).toBe(
      "unclassified",
    );
  });

  it("maps unmatched text to unclassified and blank to none", () => {
    expect(deriveReasonCode("something odd")).toBe("unclassified");
    expect(deriveReasonCode("")).toBe("none");
    expect(deriveReasonCode("   ")).toBe("none");
    expect(deriveReasonCode(null)).toBe("none");
    expect(deriveReasonCode(undefined)).toBe("none");
  });

  it("lets an explicit code win over parsing", () => {
    expect(
      deriveReasonCode("main_red: x @ y is failing z", "needs_decision"),
    ).toBe("needs_decision");
    expect(deriveReasonCode("", "orphaned")).toBe("orphaned");
    expect(deriveReasonCode("main_red: x @ y is failing z", "")).toBe(
      "main_red",
    );
  });
});

describe("resolverFor", () => {
  it("returns the table resolver for seeded and generic codes", () => {
    expect(resolverFor("main_red")).toBe("either");
    expect(resolverFor("ci_flaky")).toBe("automation");
    expect(resolverFor("external_ci")).toBe("human");
    expect(resolverFor("orphaned")).toBe("automation");
    expect(resolverFor("other")).toBe("either");
    expect(resolverFor("patrol_reopen")).toBe("either");
    expect(categoryFor("patrol_reopen")).toBe("housekeeping");
    for (const row of SEEDED_REASON_CODES)
      expect(resolverFor(row.code)).toBe(row.resolver);
    for (const [code, r] of Object.entries(GENERIC_REASON_CODES))
      expect(resolverFor(code)).toBe(r);
  });

  it("returns unknown for unseeded and unclassified codes", () => {
    expect(resolverFor("brand_new_code")).toBe("unknown");
    expect(resolverFor("unclassified")).toBe("unknown");
    expect(resolverFor("none")).toBe("unknown");
  });
});

describe("parseMainRedGroupKey", () => {
  it("returns the base commit and failing check", () => {
    expect(
      parseMainRedGroupKey("main_red: main @ abc1234 is failing build, test"),
    ).toEqual({
      baseCommit: "abc1234",
      check: "build, test",
    });
  });

  it("returns null for text without both parts", () => {
    expect(parseMainRedGroupKey("main_red: main is red")).toBeNull();
    expect(
      parseMainRedGroupKey("main_red: main @ abc1234 is failing "),
    ).toBeNull();
    expect(parseMainRedGroupKey("external_ci: a @ b is failing c")).toBeNull();
    expect(parseMainRedGroupKey("")).toBeNull();
    expect(parseMainRedGroupKey(null)).toBeNull();
  });
});

describe("writer texts", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "patch dispatch made no progress at abc1234 — still unsettled: failing CI",
      "patch_no_progress",
      "either",
    ],
    [
      "orphaned -- PR does not exist on GitHub (auto-closed by pr-state-reconciler)",
      "orphaned",
      "automation",
    ],
    ["missing_branch", "invalid_task", "either"],
    ["missing_command", "invalid_task", "either"],
    ["misrouted_needs_plan_session_not_dev_task", "invalid_task", "either"],
    [
      "plan_source_not_found: planning/widgets is on neither main nor a branch",
      "precondition_missing",
      "either",
    ],
    [
      "plan_session_autonomous_no_spec: no spec in the worktree",
      "precondition_missing",
      "either",
    ],
    ["plan_session_account_unclear", "precondition_missing", "either"],
    ["plan_session_invalid_session_slug", "precondition_missing", "either"],
    [
      "plan_session_autonomous_hard_contradiction: a contradicts b",
      "plan_contradiction",
      "human",
    ],
    [
      "plan_session_methodology_dispatch_failed: widget failed after retry",
      "methodology_failed",
      "either",
    ],
    [
      "plan_session_methodology_schema_invalid: no tasks",
      "methodology_failed",
      "either",
    ],
    ["needs-plan: spans two services", "needs_plan", "human"],
    ["GET /prs/claim returned 403", "api_call_failed", "either"],
    ["PATCH /tasks/WID-1.1 returned 422", "api_call_failed", "either"],
    ["scripts/publish.sh failed: 126", "api_call_failed", "either"],
    ["publish.ts failed: exit code 1", "api_call_failed", "either"],
    ["bun run scripts/publish.ts failed: 403", "api_call_failed", "either"],
    ["Post-merge CI still pending", "post_merge_ci_pending", "either"],
    [
      "No GitHub Actions runs observed on the post-merge commit",
      "post_merge_ci_pending",
      "either",
    ],
    ["No post-merge CI run appeared", "post_merge_ci_pending", "either"],
    ["Post-merge CI never triggered", "post_merge_ci_pending", "either"],
    ["Deploy stage failed — widget", "post_merge_deploy_failed", "human"],
    ["Deploy stage cancelled", "post_merge_deploy_failed", "human"],
    ["Post-merge deploy did not finish", "post_merge_deploy_failed", "human"],
    [
      "repo acme/widgets was removed from the agent's repos",
      "access_required",
      "human",
    ],
    [
      "repo acme/widgets was removed from the agent because its bound GitHub user lost push access",
      "access_required",
      "human",
    ],
    [
      "repo acme/widgets was removed from the agent because the agent App was uninstalled from its org",
      "access_required",
      "human",
    ],
    [
      "needs access: a repository secret for the scan workflow",
      "access_required",
      "human",
    ],
  ];

  for (const [text, code, resolver] of cases) {
    it(`maps "${text}" to ${code}`, () => {
      expect(deriveReasonCode(text)).toBe(code);
      expect(resolverFor(code)).toBe(resolver as "human");
    });
  }

  it("matches prefix rows before looser substring rows", () => {
    expect(
      deriveReasonCode(
        "plan_session_autonomous_hard_contradiction: requirements_not_met vs merge-conflict",
      ),
    ).toBe("plan_contradiction");
    expect(
      deriveReasonCode(
        "patch dispatch made no progress at abc1234 — still unsettled: Deploy stage failed",
      ),
    ).toBe("patch_no_progress");
    expect(deriveReasonCode("needs-plan: Post-merge CI failed often")).toBe(
      "needs_plan",
    );
  });

  it("leaves skip, CI streak and gate texts as they were", () => {
    expect(
      deriveReasonCode(
        "Auto-blocked after 3 consecutive skips: Post-merge deploy",
      ),
    ).toBe("skip_spin");
    expect(
      deriveReasonCode(
        "Auto-blocked after 3 consecutive patch cycles hitting the same CI failure (Deploy stage failed)",
      ),
    ).toBe("ci_streak");
    expect(deriveReasonCode("gate: dev-task missing Post-merge deploy")).toBe(
      "gate",
    );
  });

  it("does not swallow unrelated text", () => {
    for (const text of [
      "the build failed: tests are red",
      "CI failed: 1",
      "Deployment failed: 500",
      "scripts/publish.sh failed: because the registry was down",
      "publish.sh failed: 3 of 4 checks",
      "the call GET /prs/claim returned 403",
      "GET /prs/claim returned nothing",
      "the function returned 403",
      "GET /prs/claim returned 4031",
      "repo acme/widgets was removed from the agent by hand",
      "the repo was removed from the agent's repos",
      "see missing_branch",
    ]) {
      expect(deriveReasonCode(text)).toBe("unclassified");
    }
  });
});

describe("categories", () => {
  const codes = [
    ...new Set([
      ...SEEDED_REASON_CODES.map((r) => r.code),
      ...Object.keys(GENERIC_REASON_CODES),
      "unclassified",
      "none",
    ]),
  ];
  const listed = Object.values(REASON_CATEGORIES).flat();

  it("gives every code exactly one category", () => {
    for (const code of codes)
      expect([code, listed.filter((c) => c === code).length]).toEqual([
        code,
        1,
      ]);
  });

  it("lists no code outside the table", () => {
    expect(listed.filter((c) => !codes.includes(c))).toEqual([]);
  });

  it("returns the category, and unnamed for a code not in the table", () => {
    expect(categoryFor("main_red")).toBe("ci");
    expect(categoryFor("needs_plan")).toBe("decision");
    expect(categoryFor("orphaned")).toBe("housekeeping");
    expect(categoryFor("unclassified")).toBe("unnamed");
    expect(categoryFor("other")).toBe("unnamed");
    expect(categoryFor("brand_new_code")).toBe("unnamed");
    expect(categoryFor("constructor")).toBe("unnamed");
  });
});

describe("classifyBlockReason", () => {
  it("re-derives a stored unclassified from the text", () => {
    expect(classifyBlockReason("unclassified", "missing_branch")).toEqual({
      code: "invalid_task",
      resolver: "either",
      category: "plan",
    });
    expect(classifyBlockReason("unclassified", "something odd")).toEqual({
      code: "unclassified",
      resolver: "unknown",
      category: "unnamed",
    });
  });

  it("keeps any other stored code", () => {
    expect(classifyBlockReason("needs_decision", "missing_branch")).toEqual({
      code: "needs_decision",
      resolver: "human",
      category: "decision",
    });
    expect(classifyBlockReason("brand_new_code", "missing_branch")).toEqual({
      code: "brand_new_code",
      resolver: "unknown",
      category: "unnamed",
    });
    expect(classifyBlockReason("none", "missing_branch").code).toBe("none");
  });

  it("derives from the text when no code is stored", () => {
    expect(classifyBlockReason(null, "missing_branch").code).toBe(
      "invalid_task",
    );
    expect(classifyBlockReason(undefined, null)).toEqual({
      code: "none",
      resolver: "unknown",
      category: "unnamed",
    });
  });
});
