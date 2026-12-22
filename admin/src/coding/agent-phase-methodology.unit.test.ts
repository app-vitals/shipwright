import { describe, expect, it } from "bun:test";
import { BadRequestError } from "@app-vitals/agent-admin/auth";
import { normalizeSubagentList } from "./agent-phase-methodology.ts";

describe("normalizeSubagentList — Codex slugs and $ prefix", () => {
  it("accepts a gpt- slug as the model", () => {
    expect(
      normalizeSubagentList("review", "shipwright:code-reviewer@gpt-6.3-astra"),
    ).toBe("shipwright:code-reviewer@gpt-6.3-astra");
    expect(normalizeSubagentList("review", "a@gpt-5.5")).toBe("a@gpt-5.5");
  });

  it("strips a leading $ from the type", () => {
    expect(
      normalizeSubagentList("review", "$shipwright:code-reviewer@opus"),
    ).toBe("shipwright:code-reviewer@opus");
    expect(normalizeSubagentList("dev-task", "$general-purpose")).toBe(
      "general-purpose",
    );
  });

  it("handles comma lists mixing tiers, slugs and $ types, deduping by type", () => {
    expect(
      normalizeSubagentList("review", "$a@gpt-5.5, b@haiku, c, a@gpt-5.5"),
    ).toBe("a@gpt-5.5,b@haiku,c");
    expect(() => normalizeSubagentList("review", "$a@opus,a@gpt-5.5")).toThrow(
      BadRequestError,
    );
  });

  it("still rejects unknown models, listing the accepted forms", () => {
    for (const bad of ["a@gpt", "a@gpt-", "a@GPT-5", "a@llama", "a@gpt 5"]) {
      expect(() => normalizeSubagentList("review", bad)).toThrow(
        /haiku, sonnet, opus, or a Codex model slug/,
      );
    }
  });

  it("keeps rejecting @model on non-review phases and the 5-entry cap", () => {
    expect(() => normalizeSubagentList("patch", "a@gpt-5.5")).toThrow(
      BadRequestError,
    );
    expect(() =>
      normalizeSubagentList("review", "a@gpt-5.5,b,c,d,e,f"),
    ).toThrow(BadRequestError);
  });

  it("passes null through", () => {
    expect(normalizeSubagentList("review", null)).toBeNull();
  });
});
