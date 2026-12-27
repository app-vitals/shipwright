/**
 * admin/src/coding/adherence-summary.unit.test.ts
 * The summarised adherence report (metrics-quality-tab 4.5): per command,
 * runs judged, fully adherent runs and per-step followed/skipped/unmeasured,
 * built from bulk reports with no per-run rows.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  type AdherenceCommand,
  type AdherenceReportOptions,
  adherenceSummary,
  buildAdherenceSummary,
  type AdherenceService,
  PATCH_REQUIRED_STEPS,
  REQUIRED_STEPS,
  REVIEW_REQUIRED_STEPS,
} from "./adherence.ts";

type Report = Awaited<ReturnType<AdherenceService["report"]>>;

function report(
  runs: { taskBearing: boolean; adherent: boolean; steps: object[] }[],
  extra: object = {},
): Report {
  return {
    runs: runs.map((r, i) => ({ runId: `r${i}`, ...r })),
    overall: {
      runs: runs.filter((r) => r.taskBearing).length,
      adherentRuns: runs.filter((r) => r.taskBearing && r.adherent).length,
    },
    ...extra,
  } as unknown as Report;
}

describe("buildAdherenceSummary", () => {
  const first = REQUIRED_STEPS[0];
  const second = REQUIRED_STEPS[1];

  it("counts runs judged, adherent runs and per-step followed/skipped/unmeasured", () => {
    const s = buildAdherenceSummary(
      "dev-task",
      report([
        {
          taskBearing: true,
          adherent: true,
          steps: [
            { stepNumber: first.stepNumber, status: "ran" },
            { stepNumber: second.stepNumber, status: "unmeasured" },
          ],
        },
        {
          taskBearing: true,
          adherent: false,
          steps: [
            { stepNumber: first.stepNumber, status: "skipped" },
            { stepNumber: second.stepNumber, status: "unmeasured" },
          ],
        },
        // A silent tick is not judged.
        {
          taskBearing: false,
          adherent: true,
          steps: [{ stepNumber: first.stepNumber, status: "ran" }],
        },
      ]),
    );
    expect(s.command).toBe("dev-task");
    expect(s.runs).toBe(2);
    expect(s.adherentRuns).toBe(1);
    expect(s.steps).toHaveLength(REQUIRED_STEPS.length);
    expect(s.steps[0]).toEqual({
      stepNumber: first.stepNumber,
      title: first.title,
      proofKind: first.proofKind,
      followed: 1,
      skipped: 1,
      skippedWithReason: 0,
      skippedNoReason: 1,
      skippedNoReasonGiven: 0,
      skippedNotRecorded: 1,
      skippedWithReasonBySource: {},
      unmeasured: 0,
    });
    expect(s.steps[1]).toMatchObject({
      followed: 0,
      skipped: 0,
      unmeasured: 2,
    });
  });

  it("splits skipped steps into with-reason (by source) and no-reason", () => {
    const n = first.stepNumber;
    const run = (step: object) => ({
      taskBearing: true,
      adherent: false,
      steps: [{ stepNumber: n, ...step }],
    });
    const s = buildAdherenceSummary(
      "dev-task",
      report([
        run({ status: "skipped", reasonSource: "self-reported" }),
        run({ status: "skipped", reasonSource: "self-reported" }),
        run({ status: "skipped", reasonSource: "task-blocked" }),
        run({ status: "skipped" }),
        run({ status: "ran" }),
        // A silent tick is not judged, so it is not counted.
        {
          taskBearing: false,
          adherent: false,
          steps: [{ stepNumber: n, status: "skipped" }],
        },
      ]),
    );
    const step = s.steps[0];
    expect(step.skipped).toBe(4);
    expect(step.skippedWithReason).toBe(3);
    expect(step.skippedNoReason).toBe(1);
    expect(step.skippedWithReasonBySource).toEqual({
      "self-reported": 2,
      "task-blocked": 1,
    });
    for (const st of s.steps) {
      expect(st.skippedWithReason + st.skippedNoReason).toBe(st.skipped);
    }
  });

  it("uses each command's own required-steps table", () => {
    const empty = report([]);
    expect(buildAdherenceSummary("patch", empty).steps).toHaveLength(
      PATCH_REQUIRED_STEPS.length,
    );
    expect(buildAdherenceSummary("review", empty).steps).toHaveLength(
      REVIEW_REQUIRED_STEPS.length,
    );
  });

  it("carries no per-run rows and flags truncation only when set", () => {
    const s = buildAdherenceSummary(
      "review",
      report([{ taskBearing: true, adherent: true, steps: [] }]),
    );
    expect(JSON.stringify(s)).not.toContain("runId");
    expect("truncated" in s).toBe(false);
    const t = buildAdherenceSummary("review", report([], { truncated: true }));
    expect(t.truncated).toBe(true);
  });
});

describe("adherenceSummary", () => {
  it("reads each command in bulk for the account and echoes the window", async () => {
    const calls: { command?: AdherenceCommand; options?: object }[] = [];
    const svc = {
      report: async (
        _from?: string,
        _to?: string,
        _agentId?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        calls.push({ command, options });
        return report([]);
      },
    };
    const out = await adherenceSummary(svc, {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      scope: accountScope("acct-1"),
    });
    expect(out.commands.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(out.accountId).toBe("acct-1");
    expect(out.from).toBe("2026-01-01T00:00:00.000Z");
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.options).toEqual({
        scope: accountScope("acct-1"),
        bulk: true,
        skipCost: true,
      });
    }
  });

  it("omits the account filter for an all-accounts request and surfaces truncation", async () => {
    const seen: (AdherenceReportOptions | undefined)[] = [];
    const svc = {
      report: async (
        _f?: string,
        _t?: string,
        _a?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        seen.push(options);
        return report([], command === "patch" ? { truncated: true } : {});
      },
    };
    const out = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    expect(out.accountId).toBeNull();
    expect(seen.every((o) => o && !("accountId" in o) && o.bulk)).toBe(true);
    expect(out.truncated).toBe(true);
  });
});
