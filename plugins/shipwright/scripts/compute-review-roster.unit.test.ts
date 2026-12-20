import { describe, expect, it } from "bun:test";
import { computeRoster } from "./compute-review-roster";

const two = [
  { type: "shipwright:code-reviewer", model: "sonnet" },
  { type: "security:reviewer", model: "opus" },
];

describe("computeRoster", () => {
  it("lists every reviewer in configured order with posted counts", () => {
    expect(
      computeRoster({ reviewers: two, sources: { f1: ["security:reviewer"] } }),
    ).toBe(
      "Reviewers:\n- shipwright:code-reviewer (sonnet, no findings)\n- security:reviewer (opus, 1 finding)",
    );
  });

  it("counts a shared finding for each reporting reviewer and pluralises", () => {
    const out = computeRoster({
      reviewers: two,
      sources: {
        f1: ["shipwright:code-reviewer", "security:reviewer"],
        f2: ["shipwright:code-reviewer"],
      },
    });
    expect(out).toContain("- shipwright:code-reviewer (sonnet, 2 findings)");
    expect(out).toContain("- security:reviewer (opus, 1 finding)");
  });

  it("strips @model suffixes and dedupes reviewers", () => {
    const out = computeRoster({
      reviewers: [...two, { type: "security:reviewer@opus", model: "opus" }],
      sources: { f1: ["security:reviewer@opus"] },
    });
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("- security:reviewer (opus, 1 finding)");
  });

  it("returns empty text for a single reviewer", () => {
    expect(computeRoster({ reviewers: [two[0]], sources: {} })).toBe("");
  });
});
