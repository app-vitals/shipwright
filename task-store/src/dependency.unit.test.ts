/**
 * task-store/src/dependency.unit.test.ts
 *
 * Unit tests for parseDependency() / isFlaggedEdgeSatisfied(). Pure logic.
 */

import { describe, expect, it } from "bun:test";
import { isFlaggedEdgeSatisfied, parseDependency } from "./dependency.ts";

describe("parseDependency", () => {
  it("parses a bare id as unflagged", () => {
    expect(parseDependency("TASK-1")).toEqual({ id: "TASK-1", gate: null });
  });

  it("parses ID@released", () => {
    expect(parseDependency("TASK-1@released")).toEqual({
      id: "TASK-1",
      gate: "released",
    });
  });

  it("parses ID@deployed", () => {
    expect(parseDependency("TASK-1@deployed")).toEqual({
      id: "TASK-1",
      gate: "deployed",
    });
  });

  it("treats an unrecognised suffix as part of the id (stays unflagged)", () => {
    expect(parseDependency("TASK-1@merged")).toEqual({
      id: "TASK-1@merged",
      gate: null,
    });
  });

  it("does not parse a flag with an empty id", () => {
    expect(parseDependency("@released")).toEqual({
      id: "@released",
      gate: null,
    });
  });

  it("only splits on the last @", () => {
    expect(parseDependency("a@b@deployed")).toEqual({
      id: "a@b",
      gate: "deployed",
    });
  });
});

describe("isFlaggedEdgeSatisfied", () => {
  const T = "2026-01-01T00:00:00.000Z";

  it("deployed with releasedAt satisfies both @released and @deployed", () => {
    const dep = { status: "deployed", releasedAt: T, deployedAt: T };
    expect(isFlaggedEdgeSatisfied("released", dep)).toBe(true);
    expect(isFlaggedEdgeSatisfied("deployed", dep)).toBe(true);
  });

  it("released without deployedAt satisfies @released only", () => {
    const dep = { status: "released", releasedAt: T, deployedAt: null };
    expect(isFlaggedEdgeSatisfied("released", dep)).toBe(true);
    expect(isFlaggedEdgeSatisfied("deployed", dep)).toBe(false);
  });

  it("merged with neither timestamp satisfies neither", () => {
    const dep = { status: "merged" };
    expect(isFlaggedEdgeSatisfied("released", dep)).toBe(false);
    expect(isFlaggedEdgeSatisfied("deployed", dep)).toBe(false);
  });

  it("gates a closed status on its timestamp", () => {
    expect(
      isFlaggedEdgeSatisfied("released", { status: "merged", releasedAt: T }),
    ).toBe(true);
    expect(
      isFlaggedEdgeSatisfied("deployed", { status: "merged", releasedAt: T }),
    ).toBe(false);
    expect(
      isFlaggedEdgeSatisfied("deployed", { status: "merged", deployedAt: T }),
    ).toBe(true);
  });

  it("a status equal to the gate satisfies it for legacy unstamped rows", () => {
    expect(isFlaggedEdgeSatisfied("released", { status: "released" })).toBe(
      true,
    );
    expect(isFlaggedEdgeSatisfied("deployed", { status: "deployed" })).toBe(
      true,
    );
  });

  it("deployed with null releasedAt satisfies @released", () => {
    const dep = { status: "deployed", releasedAt: null, deployedAt: T };
    expect(isFlaggedEdgeSatisfied("released", dep)).toBe(true);
    expect(isFlaggedEdgeSatisfied("deployed", dep)).toBe(true);
    expect(isFlaggedEdgeSatisfied("released", { status: "deployed" })).toBe(
      true,
    );
  });

  it("done and cancelled satisfy every flagged edge", () => {
    for (const gate of ["released", "deployed"] as const)
      for (const status of ["done", "cancelled"])
        expect(isFlaggedEdgeSatisfied(gate, { status })).toBe(true);
  });

  it("open statuses never satisfy, even with timestamps", () => {
    for (const gate of ["released", "deployed"] as const)
      for (const status of ["pending", "in_progress", "pr_open", "approved"])
        expect(
          isFlaggedEdgeSatisfied(gate, {
            status,
            releasedAt: T,
            deployedAt: T,
          }),
        ).toBe(false);
  });
});
