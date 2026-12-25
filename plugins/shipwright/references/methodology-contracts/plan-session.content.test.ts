import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REFERENCE_PATH = join(import.meta.dir, "plan-session.md");

let content: string;

beforeAll(() => {
  if (existsSync(REFERENCE_PATH)) {
    content = readFileSync(REFERENCE_PATH, "utf-8");
  } else {
    content = "";
  }
});

describe("plan-session.md — file exists and has content", () => {
  it("file exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("is non-empty", () => {
    expect(content.length).toBeGreaterThan(200);
  });
});

describe("plan-session.md — framed as an implementation-agnostic interface contract", () => {
  it("frames the contract as applying to any plan-session-phase subagent, not just the built-in implementation", () => {
    expect(content.toLowerCase()).toMatch(
      /any (?:subagent plugged into the "plan-session"|plan-session-phase subagent)|custom subagent/,
    );
  });

  it("references skills/plan-session/SKILL.md as the reference implementation", () => {
    expect(content).toContain("skills/plan-session/SKILL.md");
  });

  it("names the plan-session AgentPhaseMethodology phase value", () => {
    expect(content).toContain('"plan-session"');
  });
});

describe("plan-session.md — inputs", () => {
  it("documents the specs[] input with number, path and content", () => {
    expect(content).toContain("`specs[]`");
    for (const f of ["number", "path", "content"]) {
      expect(content).toContain(f);
    }
    expect(content).toContain("PRODUCT-SPEC.md");
  });

  it("documents homeRepo and repos[] inputs", () => {
    expect(content).toContain("`homeRepo`");
    expect(content).toContain("`repos[]`");
  });

  it("no longer defines the single specContent or repo inputs", () => {
    expect(content).not.toContain("- **`specContent`**");
    expect(content).not.toContain("- **`repo`**");
    expect(content).toContain("single `specContent` input no longer exists");
    expect(content).toContain("single `repo` input no longer exists");
  });

  it("documents the session input", () => {
    expect(content).toContain("`session`");
  });

  it("documents the existing-session-tasks dedup input", () => {
    expect(content).toContain("existingSessionTaskIds");
  });

  it("documents the open-cross-session-tasks input", () => {
    expect(content).toContain("openCrossSessionTasks");
  });

  it("documents the optional test layer definitions input with its fallback", () => {
    expect(content).toContain("testLayerDefs");
    expect(content).toContain("test-system.md");
  });

  it("documents the optional principles input", () => {
    expect(content).toContain("principles");
    expect(content).toContain("principles.yml");
  });

  it("documents the autonomous mode input and its ambiguity bar", () => {
    expect(content).toContain("autonomous");
    expect(content.toLowerCase()).toContain("soft ambiguity");
    expect(content.toLowerCase()).toContain("hard contradiction");
  });
});

describe("plan-session.md — output", () => {
  it("documents the tasks[] array", () => {
    expect(content).toContain("tasks[]");
  });

  it("cross-references the bulk-POST task-store schema", () => {
    expect(content).toContain("task-store/prisma/schema.prisma");
    expect(content).toContain("BulkInsertItemSchema");
  });

  it("documents every bulk-POST task field", () => {
    for (const field of [
      "id",
      "source",
      "session",
      "specNumber",
      "repo",
      "title",
      "description",
      "acceptanceCriteria",
      "layer",
      "branch",
      "dependencies",
      "status",
      "hitl",
      "pr",
      "hours",
      "complexity",
      "model",
    ]) {
      expect(content).toContain(`\`${field}\``);
    }
  });

  it("documents planMarkdown and that the caller (not the subagent) writes PLAN.md", () => {
    expect(content).toContain("planMarkdown");
    expect(content).toContain("PLAN.md");
  });

  it("states planMarkdown is this pass only", () => {
    expect(content).toContain("this pass only");
  });

  it("documents decisionLog[]", () => {
    expect(content).toContain("decisionLog");
  });

  it("documents hardContradiction and its null-on-success contract", () => {
    expect(content).toContain("hardContradiction");
    expect(content).toContain("null");
  });
});

describe("plan-session.md — scope", () => {
  it("clarifies the subagent does not touch the task store, filesystem, or GitHub directly", () => {
    expect(content.toLowerCase()).toContain("task store");
    expect(content.toLowerCase()).toMatch(
      /does not touch the task store, the filesystem, or github/,
    );
  });

  it("clarifies the wrapper owns writing PLAN.md, the plan POST, and the plan PR", () => {
    expect(content).toContain("/sessions/{session}/plan");
    expect(content.toLowerCase()).toContain("plan pr");
  });
});

describe("plan-session.md — task priority (TP-1.4)", () => {
  // The priority bullet ends at the next top-level `- **` output bullet.
  const priorityBullet = () => {
    const idx = content.indexOf("  - `priority`");
    return content.slice(idx, content.indexOf("\n- **", idx));
  };

  it("includes priority in the output JSON example", () => {
    expect(content).toMatch(/"priority": "medium"/);
  });

  it("documents priority as low | medium | high mapping to Task.priority", () => {
    const bullet = priorityBullet();
    expect(bullet).toContain('"low" | "medium" | "high"');
    expect(bullet).toContain("`Task.priority`");
    expect(bullet).toContain("`String?`");
  });

  it("defaults to medium and reserves high for explicit human requests", () => {
    const bullet = priorityBullet();
    expect(bullet).toContain('`"medium"`');
    expect(bullet.toLowerCase()).toContain("explicitly");
  });
});

describe("plan-session.md — sufficiency claims need a verified call set", () => {
  const flat = () => content.replace(/\s+/g, " ");
  it("states the call-set enumeration rule", () => {
    expect(flat()).toContain("enumerated, verified call set");
    expect(flat()).toContain("every path it requests");
    expect(flat()).toContain("`file:line`");
    expect(flat()).toContain("handler gate");
    expect(flat()).toContain("middleware allowlist");
    expect(flat()).toContain("never against route descriptions or docs");
    expect(flat()).toContain("enumeration table");
  });

  it("states the verification acceptance-criterion and dependency rule", () => {
    expect(flat()).toContain("asserts sufficiency, equivalence or safe removal");
    expect(flat()).toContain("evidence to record in the PR");
    expect(flat()).toContain("must depend on the task that widens or verifies it");
  });
});
