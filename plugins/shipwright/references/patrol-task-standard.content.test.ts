/**
 * patrol-task-standard.md content tests
 *
 * Verifies the patrol task standard states what a patrol-filed task carries,
 * the checks before filing, what goes to a person, and how false alarms and
 * weak rules are filed. Content-assertion only.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REFERENCE_PATH = join(import.meta.dir, "patrol-task-standard.md");

let content: string;
/** Whitespace collapsed, so a re-wrapped line does not fail a phrase. */
let text: string;

beforeAll(() => {
  content = existsSync(REFERENCE_PATH)
    ? readFileSync(REFERENCE_PATH, "utf-8")
    : "";
  text = content.replace(/\s+/g, " ");
});

/** The body of one `## ` section, whitespace collapsed. */
function section(heading: string): string {
  const body = content.split(/^## /m).find((s) => s.startsWith(`${heading}\n`));
  return (body ?? "").replace(/\s+/g, " ");
}

describe("patrol-task-standard.md — what a task carries", () => {
  it("exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("requires acceptance criteria with the test decision", () => {
    const s = section("What every task carries");
    expect(s).toContain("`acceptanceCriteria`");
    expect(s).toContain("test decision");
  });

  it("requires complexity and model on the plan-session scale", () => {
    const s = section("What every task carries");
    expect(s).toContain("`complexity`");
    expect(s).toContain("`model`");
    expect(s).toContain("../skills/plan-session/SKILL.md");
  });

  it("requires a verdict with evidence and risk", () => {
    const s = section("What every task carries");
    expect(s).toContain("Verdict: real debt | false alarm | rule weakness");
    expect(s).toContain("Evidence:");
    expect(s).toContain("Risk:");
  });

  it("requires a recommendation with why on a person-bound task", () => {
    const s = section("What every task carries");
    expect(s).toContain("person-bound");
    expect(s).toContain("Recommendation: <what I would do> because <why>.");
  });
});

describe("patrol-task-standard.md — before filing", () => {
  it("confirms the problem still exists", () => {
    const s = section("Before filing");
    expect(s).toContain("Confirm the problem still exists");
    expect(s).toContain("pre-filing-verification.md");
  });

  it("lists callers before removing or tightening anything", () => {
    expect(section("Before filing")).toContain(
      "List the callers before removing or tightening anything",
    );
  });

  it("adds the applicable repo pattern rules", () => {
    expect(section("Before filing")).toContain(
      "Add the repo pattern rules that apply",
    );
  });
});

describe("patrol-task-standard.md — what goes to a person", () => {
  it("sends planning work to the plan route", () => {
    const s = section("What goes to a person for planning");
    expect(s).toContain("`plan`");
    for (const trigger of [
      "more than one task",
      "a design choice",
      "a change to access or behavior",
      "a new blocking check",
    ]) {
      expect(s).toContain(trigger);
    }
  });

  it("needs no person to add a test", () => {
    expect(section("What goes to a person for planning")).toContain(
      "Adding a test needs no person",
    );
  });

  it("treats a rule's route as a minimum", () => {
    expect(text).toContain(
      "A rule's route is a minimum: the agent may exceed it and never lowers it",
    );
  });
});

describe("patrol-task-standard.md — false alarms and weak rules", () => {
  const heading = "False alarms and weak rules";

  it("files them for a person with the proposed change", () => {
    const s = section(heading);
    expect(s).toContain("filed for a person");
    expect(s).toContain("proposed exemption or rule change");
  });

  it("explains the exemption in the task text", () => {
    const s = section(heading);
    expect(s).toContain("`accepted_risk`");
    expect(s).toContain("90 days");
    expect(s).toContain("suppressions-schema.md");
  });
});
