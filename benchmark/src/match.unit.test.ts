import { describe, expect, it } from "bun:test";
import type { Label } from "./format.ts";
import { LINE_WINDOW, matchesLocation } from "./match.ts";

const label = {
  file: "src/a.ts",
  lines: { start: 10, end: 12 },
} as Label;
const at = (line: number | null, file = "src/a.ts") =>
  matchesLocation({ file, line }, label);

describe("matchesLocation", () => {
  it("uses the 3-line window of live review's merge", () => {
    expect(LINE_WINDOW).toBe(3);
  });

  it("matches inside the label's range and within the window of it", () => {
    for (const line of [7, 8, 10, 11, 12, 14, 15]) expect(at(line)).toBe(true);
    for (const line of [1, 6, 16, 100]) expect(at(line)).toBe(false);
  });

  it("matches a finding with no line that names the same file", () => {
    expect(at(null)).toBe(true);
    expect(at(null, "src/b.ts")).toBe(false);
  });

  it("never matches another file, whatever the line", () => {
    expect(at(10, "src/b.ts")).toBe(false);
    expect(at(10, "a.ts")).toBe(false);
  });

  it("reads a leading ./ as the same file", () => {
    expect(at(10, "./src/a.ts")).toBe(true);
  });
});
