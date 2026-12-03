/**
 * Runtime parity: admin's mirrored parseDependency() must behave identically
 * to task-store's.
 */

import { describe, expect, it } from "bun:test";
import {
  DEPENDENCY_GATES as ADMIN_GATES,
  isFlaggedEdgeSatisfied as adminSatisfied,
  parseDependency as adminParse,
} from "@shipwright/admin/coding/parse-dependency";
import {
  DEPENDENCY_GATES,
  isFlaggedEdgeSatisfied,
  parseDependency,
} from "./dependency.ts";

describe("admin parseDependency mirror parity", () => {
  it("has the same gate list", () => {
    expect([...ADMIN_GATES]).toEqual([...DEPENDENCY_GATES]);
  });

  it("parses every sample identically", () => {
    for (const e of [
      "A",
      "A@released",
      "A@deployed",
      "A@merged",
      "@released",
      "a@b@deployed",
      "",
      "A@",
    ])
      expect(adminParse(e)).toEqual(parseDependency(e));
  });
});

describe("admin isFlaggedEdgeSatisfied mirror parity", () => {
  it("agrees on every status and timestamp combination", () => {
    const statuses = [
      "pending",
      "in_progress",
      "pr_open",
      "approved",
      "blocked",
      "merged",
      "released",
      "deployed",
      "done",
      "cancelled",
    ];
    const stamps = [null, "2026-01-01T00:00:00.000Z"];
    for (const gate of DEPENDENCY_GATES)
      for (const status of statuses)
        for (const releasedAt of stamps)
          for (const deployedAt of stamps) {
            const dep = { status, releasedAt, deployedAt };
            expect(adminSatisfied(gate, dep)).toBe(
              isFlaggedEdgeSatisfied(gate, dep),
            );
          }
  });
});
