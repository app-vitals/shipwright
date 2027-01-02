/**
 * plugins/shipwright/scripts/patrol-close.unit.test.ts
 *
 * The finding half of the patrol close rule (patrol-self-cleanup-3.1): which
 * open patrol tasks a scan report says are gone. Pure, no I/O. Whether a task
 * is still unstarted is decided by the task store (POST /tasks/:id/close-unstarted).
 */

import { describe, expect, test } from "bun:test";
import {
  type CandidateTask,
  PATROLS,
  parseScanReport,
  planClose,
  planReopen,
  type ScanReport,
} from "./patrol-close.ts";

const REPO = "example-org/widget";
const OK: ScanReport = {
  scan: "environments-scan",
  outcome: "ok",
  reported: [],
  skipped: [],
};

function envTask(check: string, extra: Partial<CandidateTask> = {}) {
  return {
    id: `environments-${check}-widget-2026-W52`,
    status: "pending",
    source: "environments-fix",
    repo: REPO,
    ...extra,
  } as CandidateTask;
}

describe("parseScanReport", () => {
  test("accepts a complete report", () => {
    expect(
      parseScanReport({
        scan: "x-scan",
        outcome: "ok",
        reported: ["a"],
        skipped: ["b*"],
      }),
    ).toEqual({
      scan: "x-scan",
      outcome: "ok",
      reported: ["a"],
      skipped: ["b*"],
    });
  });

  test.each([
    ["not an object", null],
    ["no outcome", { scan: "s", reported: [], skipped: [] }],
    ["no reported list", { scan: "s", outcome: "ok", skipped: [] }],
    ["no skipped list", { scan: "s", outcome: "ok", reported: [] }],
    [
      "a non-string key",
      { scan: "s", outcome: "ok", reported: [1], skipped: [] },
    ],
    ["no scan name", { outcome: "ok", reported: [], skipped: [] }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseScanReport(raw)).toThrow();
  });
});

describe("planClose — finding gone", () => {
  test("closes a task whose finding the successful scan no longer reports, naming the scan", () => {
    const plan = planClose(
      "environments",
      REPO,
      { ...OK, reported: ["tool-versions"] },
      [envTask("lockfile"), envTask("tool-versions")],
    );
    expect(plan.close.map((c) => c.id)).toEqual([
      "environments-lockfile-widget-2026-W52",
    ]);
    expect(plan.close[0].reason).toContain("environments-scan");
    expect(plan.close[0].reason).toContain("lockfile");
    expect(plan.keep).toEqual([
      {
        id: "environments-tool-versions-widget-2026-W52",
        why: "still reported: tool-versions",
      },
    ]);
  });

  test("a blocked-for-review task is a candidate like a pending one", () => {
    const plan = planClose("environments", REPO, OK, [
      envTask("error-tracking", {
        status: "blocked",
        blockedReason: "needs-review: choose a provider",
      }),
    ]);
    expect(plan.close).toHaveLength(1);
  });

  test("matches keys case-insensitively on repo and only for the patrol's own tasks", () => {
    const plan = planClose("environments", REPO, OK, [
      envTask("lockfile", { repo: "Example-Org/Widget" }),
      envTask("lockfile", { id: "other", source: "environments-fix" }),
      envTask("lockfile", { source: "entropy-fix" }),
      envTask("lockfile", { repo: "example-org/other" }),
    ]);
    expect(plan.close.map((c) => c.id)).toEqual([
      "environments-lockfile-widget-2026-W52",
    ]);
    expect(plan.keep).toEqual([
      { id: "other", why: "task id names no finding" },
    ]);
  });
});

describe("planClose — failed, partial or skipped scans close nothing", () => {
  test.each(["failed", "no_op_unknown", "partial", "skipped"])(
    "outcome %s closes nothing",
    (outcome) => {
      const plan = planClose("environments", REPO, { ...OK, outcome }, [
        envTask("lockfile"),
      ]);
      expect(plan.close).toEqual([]);
      expect(plan.held).toContain(outcome);
    },
  );

  test("a skipped wildcard closes nothing at all", () => {
    const plan = planClose("environments", REPO, { ...OK, skipped: ["*"] }, [
      envTask("lockfile"),
    ]);
    expect(plan.close).toEqual([]);
    expect(plan.held).toBeDefined();
  });

  test("a skipped step closes nothing for that step but others still close", () => {
    const tasks: CandidateTask[] = [
      {
        id: "security-gitleaks-secret-widget-2026-W52",
        status: "pending",
        source: "security-fix",
        repo: REPO,
      },
      {
        id: "security-image-cve-widget-2026-W51",
        status: "pending",
        source: "security-fix",
        repo: REPO,
      },
      {
        id: "security-posture-sbom-missing-widget-2026-W52",
        status: "pending",
        source: "security-fix",
        repo: REPO,
      },
    ];
    const plan = planClose(
      "security",
      REPO,
      {
        scan: "security-scan",
        outcome: "ok",
        reported: [],
        skipped: ["gitleaks-secret", "image-*"],
      },
      tasks,
    );
    expect(plan.close.map((c) => c.id)).toEqual([
      "security-posture-sbom-missing-widget-2026-W52",
    ]);
    expect(plan.keep.map((k) => k.why)).toEqual([
      "not checked this run: gitleaks-secret",
      "not checked this run: image-cve",
    ]);
  });
});

describe("planClose — a task covering several findings", () => {
  const cluster: CandidateTask = {
    id: "error-101",
    status: "pending",
    source: "error-fix",
    repo: REPO,
    metadata: { errorPatrol: { memberIssueIds: ["101", "102", "103"] } },
  };
  const scan = { scan: "error-scan", outcome: "ok", skipped: [] };

  test("stays open while any of its findings is still reported", () => {
    const plan = planClose("error", REPO, { ...scan, reported: ["103"] }, [
      cluster,
    ]);
    expect(plan.close).toEqual([]);
    expect(plan.keep).toEqual([
      { id: "error-101", why: "still reported: 103" },
    ]);
  });

  test("stays open while any of its findings was not checked", () => {
    const plan = planClose(
      "error",
      REPO,
      { ...scan, reported: [], skipped: ["102"] },
      [cluster],
    );
    expect(plan.close).toEqual([]);
  });

  test("closes once every one of its findings is gone", () => {
    const plan = planClose("error", REPO, { ...scan, reported: ["999"] }, [
      cluster,
    ]);
    expect(plan.close).toHaveLength(1);
    expect(plan.close[0].keys).toEqual(["101", "102", "103"]);
  });
});

describe("PATROLS — task id to finding keys", () => {
  test("environments: the check id", () => {
    expect(
      PATROLS.environments.keysOf(envTask("preview-environment"), "widget"),
    ).toEqual(["preview-environment"]);
  });

  test("security: the rule id, any week", () => {
    expect(
      PATROLS.security.keysOf(
        { id: "security-osv-cve-widget-2025-W01", status: "pending" },
        "widget",
      ),
    ).toEqual(["osv-cve"]);
  });

  test("entropy: rule ids and pattern ids, with pattern:a/b reports normalized", () => {
    expect(
      PATROLS.entropy.keysOf(
        { id: "entropy-tooling_pre_commit-widget-2026-W52", status: "pending" },
        "widget",
      ),
    ).toEqual(["tooling_pre_commit"]);
    expect(
      PATROLS.entropy.keysOf(
        {
          id: "entropy-pattern-acme-no-raw-sql-widget-2026-W52",
          status: "pending",
        },
        "widget",
      ),
    ).toEqual(["pattern-acme-no-raw-sql"]);
    expect(PATROLS.entropy.normalizeKey("pattern:acme/no-raw-sql")).toBe(
      "pattern-acme-no-raw-sql",
    );
    const plan = planClose(
      "entropy",
      REPO,
      {
        scan: "entropy-scan",
        outcome: "ok",
        reported: ["pattern:acme/no-raw-sql"],
        skipped: [],
      },
      [
        {
          id: "entropy-pattern-acme-no-raw-sql-widget-2026-W52",
          status: "pending",
          source: "entropy-fix",
          repo: REPO,
        },
      ],
    );
    expect(plan.close).toEqual([]);
  });

  test("entropy: a skipped pattern:* wildcard keeps pattern tasks but tooling tasks still close", () => {
    const plan = planClose(
      "entropy",
      REPO,
      {
        scan: "entropy-scan",
        outcome: "ok",
        reported: [],
        skipped: ["pattern:*"],
      },
      [
        {
          id: "entropy-pattern-acme-no-raw-sql-widget-2026-W52",
          status: "pending",
          source: "entropy-fix",
          repo: REPO,
        },
        {
          id: "entropy-tooling_pre_commit-widget-2026-W52",
          status: "pending",
          source: "entropy-fix",
          repo: REPO,
        },
      ],
    );
    expect(plan.close.map((c) => c.id)).toEqual([
      "entropy-tooling_pre_commit-widget-2026-W52",
    ]);
    expect(plan.keep).toEqual([
      {
        id: "entropy-pattern-acme-no-raw-sql-widget-2026-W52",
        why: "not checked this run: pattern-acme-no-raw-sql",
      },
    ]);
  });

  test("error: a task filed again (-r{n}) still names its issue", () => {
    for (const id of ["error-4711-r2", "error-4711-r12-obs"])
      expect(PATROLS.error.keysOf({ id, status: "pending" }, "widget")).toEqual(
        ["4711"],
      );
  });

  test("error: the issue id of a primary or companion task, plus cluster members", () => {
    expect(
      PATROLS.error.keysOf({ id: "error-4711", status: "pending" }, "widget"),
    ).toEqual(["4711"]);
    expect(
      PATROLS.error.keysOf(
        { id: "error-ab12-cd34-obs", status: "pending" },
        "widget",
      ),
    ).toEqual(["ab12-cd34"]);
    expect(
      PATROLS.error.keysOf(
        {
          id: "error-1",
          status: "pending",
          metadata: { errorPatrol: { memberIssueIds: ["2", 3, "1"] } },
        },
        "widget",
      ),
    ).toEqual(["1", "2"]);
  });

  test("a task id from another repo slug or without a week names no finding", () => {
    expect(
      PATROLS.environments.keysOf(
        { id: "environments-lockfile-gadget-2026-W52", status: "pending" },
        "widget",
      ),
    ).toEqual([]);
    expect(
      PATROLS.security.keysOf(
        { id: "security-osv-cve-widget", status: "pending" },
        "widget",
      ),
    ).toEqual([]);
  });
});

describe("planReopen — a self-closed error issue is reported again", () => {
  const report: ScanReport = {
    scan: "error-scan",
    outcome: "ok",
    reported: ["101"],
    skipped: [],
  };
  const closed = (id: string, extra: Partial<CandidateTask> = {}) =>
    ({
      id,
      status: "cancelled",
      source: "error-fix",
      repo: REPO,
      note: "patrol self-close: error-scan no longer reports 101",
      ...extra,
    }) as CandidateTask;

  test("reopens to the status the task was closed from", () => {
    const out = planReopen("error", REPO, report, [
      closed("error-101"),
      closed("error-101-obs", { blockedReason: "needs-review: which level?" }),
    ]);
    expect(out).toEqual([
      { id: "error-101", blocked: false },
      {
        id: "error-101-obs",
        blocked: true,
        blockedReason: "needs-review: which level?",
        reasonCode: "needs_review",
      },
    ]);
  });

  test.each([
    ["needs-plan: spans two services", undefined, "needs_plan"],
    [
      "needs-review: which level?",
      "contract_change_gate",
      "contract_change_gate",
    ],
  ])("keeps the stored reason %s and its code", (reason, stored, code) => {
    const [out] = planReopen("error", REPO, report, [
      closed("error-101", {
        blockedReason: reason,
        blockedReasonCode: stored,
      }),
    ]);
    expect(out).toMatchObject({ blockedReason: reason, reasonCode: code });
  });

  test("reopens a cluster task when any member issue is reported", () => {
    const task = closed("error-200", {
      metadata: { errorPatrol: { memberIssueIds: ["101"] } },
    });
    expect(planReopen("error", REPO, report, [task]).map((t) => t.id)).toEqual([
      "error-200",
    ]);
  });

  test.each([
    ["cancelled by someone else", closed("error-101", { note: "not wanted" })],
    ["no note", closed("error-101", { note: null })],
    ["issue still gone", closed("error-999")],
    ["another repo", closed("error-101", { repo: "example-org/other" })],
    ["not cancelled", closed("error-101", { status: "done" })],
  ])("leaves a task alone: %s", (_label, task) => {
    expect(planReopen("error", REPO, report, [task])).toEqual([]);
  });

  test("a task left holding by a failed unblock is reopened as pending again", () => {
    const [first] = planReopen("error", REPO, report, [closed("error-101")]);
    expect(first).toEqual({ id: "error-101", blocked: false });
    const [out] = planReopen("error", REPO, report, [
      closed("error-101", {
        blockedReason:
          "patrol reopen: the error is reported again; held as blocked while the task is restored to pending. Recommendation: unblock it because the restore did not finish.",
      }),
    ]);
    expect(out).toEqual({ id: "error-101", blocked: false });
  });

  test("a failed scan reopens nothing", () => {
    expect(
      planReopen("error", REPO, { ...report, outcome: "failed" }, [
        closed("error-101"),
      ]),
    ).toEqual([]);
  });

  test("patrols that date their task ids never reopen; they file a fresh task", () => {
    for (const id of ["environments", "security", "entropy"] as const) {
      expect(PATROLS[id].reopen).toBeUndefined();
    }
  });
});
