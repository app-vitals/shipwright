import { describe, expect, it } from "bun:test";
import {
  checkPromptInput,
  listCodexSkills,
  listedSkills,
} from "./check-codex-package.ts";
import {
  displayName,
  renderOpenAiYaml,
  shortDescription,
} from "./codex-metadata.ts";

const skills = [
  { name: "review", implicit: false },
  { name: "review-staged", implicit: false },
  { name: "research", implicit: true },
];

describe("checkPromptInput", () => {
  it("accepts exactly the implicit skills", () => {
    expect(checkPromptInput("- shipwright:research: x", skills)).toEqual([]);
  });

  it("reports a missing implicit skill, a listed explicit one and source-command entries", () => {
    const problems = checkPromptInput(
      "shipwright:review-staged source-command-x",
      skills,
    );
    expect(problems).toContain("skill list is missing shipwright:research");
    expect(problems).toContain(
      "shipwright:review-staged is listed although implicit invocation is off",
    );
    expect(problems).toContain("skill list contains a source-command-* entry");
  });

  it("does not match a name that is a prefix of another", () => {
    expect(listedSkills("shipwright:review-staged")).toEqual(["review-staged"]);
  });
});

describe("listCodexSkills", () => {
  it("reads implicit invocation from the generated openai.yaml", () => {
    const all = listCodexSkills();
    expect(all.find((s) => s.name === "dev-task")?.implicit).toBe(false);
    expect(all.find((s) => s.name === "research")?.implicit).toBe(true);
  });
});

describe("codex metadata", () => {
  it("formats names and trims descriptions", () => {
    expect(displayName("plan-session")).toBe("Plan Session");
    expect(displayName("hitl")).toBe("HITL");
    expect(shortDescription("Do a thing — with detail")).toBe("Do a thing");
    expect(shortDescription("x".repeat(150))).toHaveLength(100);
  });

  it("emits the policy block only for explicit-only skills", () => {
    expect(renderOpenAiYaml("merge", "d")).toContain(
      "allow_implicit_invocation: false",
    );
    expect(renderOpenAiYaml("research", "d")).not.toContain("policy");
  });
});
