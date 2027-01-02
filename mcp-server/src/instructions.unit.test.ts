import { describe, expect, it } from "bun:test";
import { buildInstructions } from "./instructions.ts";

describe("buildInstructions with a partial tool set", () => {
  it("names only the served tools and drops lines left empty", () => {
    const out = buildInstructions(
      new Set(["tasks_list", "task_get", "chat_send"]),
    );
    expect(out).toContain("\n- Progress: tasks_list, task_get.\n");
    expect(out).not.toContain("Blocked or stuck");
    expect(out).not.toContain("Metrics and outcomes");
    expect(out).not.toContain("Progress, blocks and outcomes");
    expect(out).toEndWith("\nTo have a step run, ask an agent with chat_send.");
  });

  it("joins two messaging tools with 'and'", () => {
    expect(buildInstructions(new Set(["chat_send", "chat_wait"]))).toEndWith(
      "ask an agent with chat_send and chat_wait.",
    );
  });

  it("does not offer a way to message agents without chat_send", () => {
    const out = buildInstructions(new Set(["chat_agents_list", "chat_wait"]));
    expect(out).toEndWith(
      "This connection cannot message agents, so a person asks an agent to run a step.",
    );
    expect(out).not.toContain("chat_");
  });
});
