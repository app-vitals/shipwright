import { describe, expect, it } from "bun:test";
import { closingMessageEventValue } from "./closing-message.ts";

describe("closingMessageEventValue", () => {
  it("stores statedReasons only when given and non-empty", () => {
    const statedReasons = [{ step: "6.5", reason: "nothing to verify" }];
    const base = { runId: "r1", phase: "patch", message: "done" };
    expect(
      JSON.parse(closingMessageEventValue({ ...base, statedReasons })),
    ).toEqual({ ...base, statedReasons });
    expect(JSON.parse(closingMessageEventValue(base))).toEqual(base);
    expect(
      JSON.parse(closingMessageEventValue({ ...base, statedReasons: [] })),
    ).not.toHaveProperty("statedReasons");
  });
});
