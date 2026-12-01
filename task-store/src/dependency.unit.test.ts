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
  it("is satisfied only by the exact status, done or cancelled", () => {
    for (const gate of ["released", "deployed"] as const) {
      const other = gate === "released" ? "deployed" : "released";
      expect(isFlaggedEdgeSatisfied(gate, gate)).toBe(true);
      expect(isFlaggedEdgeSatisfied(gate, "done")).toBe(true);
      expect(isFlaggedEdgeSatisfied(gate, "cancelled")).toBe(true);
      expect(isFlaggedEdgeSatisfied(gate, other)).toBe(false);
      for (const s of [
        "pending",
        "in_progress",
        "pr_open",
        "approved",
        "merged",
      ])
        expect(isFlaggedEdgeSatisfied(gate, s)).toBe(false);
    }
  });
});
