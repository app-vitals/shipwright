import { describe, expect, it } from "bun:test";
import {
  deriveCheckName,
  episodeDurationMs,
  mainRedGroupKey,
  summarizeReasonSources,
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

describe("summarizeReasonSources", () => {
  const row = (
    reasonSource: "sent" | "parsed" | "missing" | null,
    startedMethod: string | null = null,
  ) => ({ reasonSource, startedMethod });

  it("counts each source and keeps unrecorded episodes apart", () => {
    expect(
      summarizeReasonSources([
        row("sent", "fail"),
        row("sent", "update"),
        row("parsed", "fail"),
        row(null, "fail"),
      ]),
    ).toEqual({
      sent: 2,
      parsed: 1,
      missing: 0,
      notRecorded: 1,
      missingByMethod: [],
    });
  });

  it("groups missing by method, most first, with no method as unknown", () => {
    expect(
      summarizeReasonSources([
        row("missing", "update"),
        row("missing", "fail"),
        row("missing", "update"),
        row("missing", null),
      ]).missingByMethod,
    ).toEqual([
      { method: "update", episodes: 2 },
      { method: "fail", episodes: 1 },
      { method: "unknown", episodes: 1 },
    ]);
  });
});
