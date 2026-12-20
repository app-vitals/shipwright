/**
 * learn-dream task builder vs the task-store bulk validator: every emitted
 * task must pass validateBulkTasks (the validator behind POST /tasks/bulk).
 */
import { describe, expect, it } from "bun:test";
import { scopeTaskCreates } from "../../../task-store/src/access-policy.ts";
import { testPrincipal } from "../../../task-store/src/test-principal.ts";
import { stampAccountId, validateBulkTasks } from "../../../task-store/src/routes/tasks.ts";
import {
  buildLearnDreamTasks,
  type LearnDreamCandidate,
} from "./learn-dream-tasks.ts";

const base: LearnDreamCandidate = {
  kind: "edit",
  repo: "acme/widgets",
  file: "CLAUDE.md",
  change: "Prefer bun over npm",
  evidence: ["s1"],
  route: "auto",
  needs_review: null,
  local_justification: null,
};

describe("learn-dream tasks pass the task-store bulk validator", () => {
  it("accepts auto and review tasks for an agent scoped to the repo", () => {
    const { tasks } = buildLearnDreamTasks(
      [
        base,
        { ...base, file: "docs/x.md", route: "review", needs_review: "Keep?" },
        { ...base, file: "scripts/y.ts", change: "other" },
      ],
      new Set(["acme/widgets"]),
      [],
      "2026-W48",
    );
    expect(tasks).toHaveLength(3);
    const copy = tasks.map((t) => ({ ...t })) as Record<string, unknown>[];
    expect(() => validateBulkTasks(copy)).not.toThrow();
    expect(() =>
      scopeTaskCreates(testPrincipal({ repos: ["acme/widgets"] }), copy),
    ).not.toThrow();
    stampAccountId(copy, "acct");
    for (const t of copy) {
      expect(t.accountId).toBe("acct");
      expect(typeof t.branch === "string" && t.branch.length > 0).toBe(true);
    }
  });
});
