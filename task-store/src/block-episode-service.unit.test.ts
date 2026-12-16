import { describe, expect, it } from "bun:test";
import {
  deriveCheckName,
  episodeDurationMs,
  mainRedGroupKey,
} from "./block-episode-service.ts";

describe("block-episode-service helpers", () => {
  it("deriveCheckName reads main_red signature and a trailing (check)", () => {
    expect(
      deriveCheckName("main_red: main @ abc1234 is failing build, test"),
    ).toBe("build, test");
    expect(
      deriveCheckName(
        "Auto-blocked after 3 consecutive patch cycles hitting the same CI failure (build)",
      ),
    ).toBe("build");
    expect(deriveCheckName("needs a human")).toBeNull();
    expect(deriveCheckName(null)).toBeNull();
  });
  it("group key joins base commit and check", () => {
    expect(mainRedGroupKey("abc", "build")).toBe("main_red:abc:build");
  });
  it("duration is end minus start, null while open", () => {
    const s = new Date("2026-01-01T00:00:00Z");
    expect(
      episodeDurationMs({
        startTime: s,
        endTime: new Date(s.getTime() + 5000),
      }),
    ).toBe(5000);
    expect(episodeDurationMs({ startTime: s, endTime: null })).toBeNull();
  });
});
