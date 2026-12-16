/**
 * task-store/src/ci-verdict.unit.test.ts
 * Pure calculation: workflow flake verdicts and base-red-after-merge.
 */

import { describe, expect, it } from "bun:test";
import {
  baseRedAfterMerge,
  type WorkflowResult,
  workflowVerdict,
} from "./ci-verdict.ts";

describe("workflowVerdict", () => {
  it("returns null when there are no attempts", () => {
    expect(workflowVerdict([])).toBeNull();
  });

  it("returns null when the first attempt passed", () => {
    expect(workflowVerdict([{ conclusion: "success" }])).toBeNull();
    expect(
      workflowVerdict([{ conclusion: "success" }, { conclusion: "failure" }]),
    ).toBeNull();
  });

  it("returns null when the first attempt was cancelled", () => {
    expect(
      workflowVerdict([{ conclusion: "cancelled" }, { conclusion: "success" }]),
    ).toBeNull();
  });

  it("returns null when the first attempt is still pending", () => {
    expect(workflowVerdict([{ conclusion: null }])).toBeNull();
  });

  it("returns flake when a failed first attempt is followed by a pass", () => {
    expect(
      workflowVerdict([{ conclusion: "failure" }, { conclusion: "success" }]),
    ).toBe("flake");
  });

  it("returns real when a failed first attempt is followed by a failure", () => {
    expect(
      workflowVerdict([{ conclusion: "failure" }, { conclusion: "failure" }]),
    ).toBe("real");
  });

  it("returns unknown when a failed first attempt has no rerun", () => {
    expect(workflowVerdict([{ conclusion: "failure" }])).toBe("unknown");
  });

  it("returns unknown when a failed first attempt is followed by a cancel", () => {
    expect(
      workflowVerdict([{ conclusion: "failure" }, { conclusion: "cancelled" }]),
    ).toBe("unknown");
  });

  it("returns unknown when reruns are skipped or pending", () => {
    expect(
      workflowVerdict([{ conclusion: "failure" }, { conclusion: "skipped" }]),
    ).toBe("unknown");
    expect(
      workflowVerdict([{ conclusion: "failure" }, { conclusion: null }]),
    ).toBe("unknown");
  });

  it("treats timed_out and startup_failure as failures", () => {
    expect(
      workflowVerdict([{ conclusion: "timed_out" }, { conclusion: "success" }]),
    ).toBe("flake");
    expect(
      workflowVerdict([
        { conclusion: "startup_failure" },
        { conclusion: "timed_out" },
      ]),
    ).toBe("real");
    expect(workflowVerdict([{ conclusion: "timed_out" }])).toBe("unknown");
  });

  it("prefers flake when a pass appears after an earlier failure", () => {
    expect(
      workflowVerdict([
        { conclusion: "failure" },
        { conclusion: "failure" },
        { conclusion: "success" },
      ]),
    ).toBe("flake");
  });
});

describe("baseRedAfterMerge", () => {
  const result = (
    phase: WorkflowResult["phase"],
    finalConclusion: WorkflowResult["finalConclusion"],
    verdict: WorkflowResult["verdict"],
  ): WorkflowResult => ({ phase, finalConclusion, verdict });

  it("returns true when a post-merge failure is real", () => {
    expect(baseRedAfterMerge([result("post_merge", "failure", "real")])).toBe(
      true,
    );
  });

  it("returns true when a post-merge failure is unknown", () => {
    expect(
      baseRedAfterMerge([result("post_merge", "failure", "unknown")]),
    ).toBe(true);
  });

  it("returns false when the only post-merge failure is a flake", () => {
    expect(baseRedAfterMerge([result("post_merge", "failure", "flake")])).toBe(
      false,
    );
  });

  it("returns false when there are no results", () => {
    expect(baseRedAfterMerge([])).toBe(false);
  });

  it("ignores pre-merge failures", () => {
    expect(baseRedAfterMerge([result("pre_merge", "failure", "real")])).toBe(
      false,
    );
  });

  it("returns null when a post-merge result is pending", () => {
    expect(baseRedAfterMerge([result("post_merge", null, null)])).toBeNull();
  });

  it("returns null when a pending post-merge result sits beside a real failure", () => {
    expect(
      baseRedAfterMerge([
        result("post_merge", "failure", "real"),
        result("post_merge", null, null),
      ]),
    ).toBeNull();
  });

  it("does not count a cancelled post-merge run as red", () => {
    expect(
      baseRedAfterMerge([result("post_merge", "cancelled", "unknown")]),
    ).toBe(false);
  });
});
