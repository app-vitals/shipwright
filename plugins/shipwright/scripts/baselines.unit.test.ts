/**
 * plugins/shipwright/scripts/baselines.unit.test.ts
 *
 * Unit tests for baselines.ts: new/known/stale classification and the
 * shrink-only update.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classify,
  failed,
  initBaseline,
  readBaseline,
  serializeBaseline,
  updateBaseline,
  type Violation,
} from "./baselines.ts";

const v = (file: string, snippet: string): Violation => ({ file, snippet });
const tmp = () => join(mkdtempSync(join(tmpdir(), "baseline-")), "b.json");

describe("classify", () => {
  test("a new violation fails", () => {
    const c = classify([v("a.ts", "x")], []);
    expect(c.new).toEqual([v("a.ts", "x")]);
    expect(failed(c)).toBe(true);
  });

  test("a baselined violation passes", () => {
    const c = classify([v("a.ts", "x")], [v("a.ts", "x")]);
    expect(c.known).toHaveLength(1);
    expect(failed(c)).toBe(false);
  });

  test("a stale entry fails", () => {
    const c = classify([], [v("a.ts", "x")]);
    expect(c.stale).toEqual([v("a.ts", "x")]);
    expect(failed(c)).toBe(true);
  });

  test("same snippet in another file is new, not known", () => {
    const c = classify([v("b.ts", "x")], [v("a.ts", "x")]);
    expect(c.new).toHaveLength(1);
    expect(c.stale).toHaveLength(1);
  });

  test("a different snippet in a baselined file is new, not known", () => {
    const c = classify([v("a.ts", "y")], [v("a.ts", "x")]);
    expect(c.new).toEqual([v("a.ts", "y")]);
    expect(c.stale).toEqual([v("a.ts", "x")]);
    expect(c.known).toEqual([]);
  });

  test("identical violations are matched as a multiset", () => {
    const c = classify([v("a.ts", "x"), v("a.ts", "x")], [v("a.ts", "x")]);
    expect(c.known).toHaveLength(1);
    expect(c.new).toHaveLength(1);
  });

  test("surplus duplicate baseline entries are stale", () => {
    const c = classify([v("a.ts", "x")], [v("a.ts", "x"), v("a.ts", "x")]);
    expect(c.known).toHaveLength(1);
    expect(c.stale).toEqual([v("a.ts", "x")]);
    expect(failed(c)).toBe(true);
  });
});

describe("classify extra fields", () => {
  test("new and known keep line/patternId; stale stays {file, snippet}", () => {
    const withExtra = (file: string, snippet: string, line: number) => ({
      file,
      snippet,
      line,
      patternId: "p1",
    });
    const c = classify(
      [withExtra("b.ts", "n", 7), withExtra("a.ts", "k", 3)],
      [v("a.ts", "k"), { file: "z.ts", snippet: "s", line: 1 } as Violation],
    );
    expect(c.new).toEqual([withExtra("b.ts", "n", 7)]);
    expect(c.new[0]?.line).toBe(7);
    expect(c.known).toEqual([withExtra("a.ts", "k", 3)]);
    expect(c.stale).toEqual([v("z.ts", "s")]);
  });
});

describe("serialization", () => {
  test("sorted, stable and without line numbers", () => {
    const out = serializeBaseline([
      { file: "b.ts", snippet: "y", line: 9 } as Violation,
      v("a.ts", "z"),
      v("a.ts", "x"),
    ]);
    expect(out).not.toContain("line");
    expect(JSON.parse(out).version).toBe(1);
    expect(JSON.parse(out).entries).toEqual([
      v("a.ts", "x"),
      v("a.ts", "z"),
      v("b.ts", "y"),
    ]);
    expect(serializeBaseline(JSON.parse(out).entries)).toBe(out);
    expect(out.endsWith("\n")).toBe(true);
  });

  test("missing file reads as empty; bad JSON names the file", () => {
    expect(readBaseline("/nonexistent/b.json")).toEqual([]);
    const p = tmp();
    writeFileSync(p, "{nope");
    expect(() => readBaseline(p)).toThrow(p);
  });
});

describe("updateBaseline (shrink-only)", () => {
  test("removes stale entries and keeps known", () => {
    const p = tmp();
    writeFileSync(p, serializeBaseline([v("a.ts", "x"), v("b.ts", "gone")]));
    const removed = updateBaseline(p, [v("a.ts", "x")]);
    expect(removed).toEqual([v("b.ts", "gone")]);
    expect(readBaseline(p)).toEqual([v("a.ts", "x")]);
  });

  test("never adds a new violation", () => {
    const p = tmp();
    writeFileSync(p, serializeBaseline([v("a.ts", "x")]));
    const before = readFileSync(p, "utf8");
    updateBaseline(p, [v("a.ts", "x"), v("c.ts", "brand-new")]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  test("removes stale while still ignoring new", () => {
    const p = tmp();
    writeFileSync(p, serializeBaseline([v("a.ts", "gone")]));
    updateBaseline(p, [v("c.ts", "new")]);
    expect(readBaseline(p)).toEqual([]);
  });

  test("drops a surplus duplicate entry, keeps one", () => {
    const p = tmp();
    writeFileSync(p, serializeBaseline([v("a.ts", "x"), v("a.ts", "x")]));
    const removed = updateBaseline(p, [v("a.ts", "x")]);
    expect(removed).toEqual([v("a.ts", "x")]);
    expect(readBaseline(p)).toEqual([v("a.ts", "x")]);
  });
});

describe("initBaseline", () => {
  test("creates the first baseline, refuses to overwrite", () => {
    const p = tmp();
    initBaseline(p, [v("a.ts", "x")]);
    expect(readBaseline(p)).toEqual([v("a.ts", "x")]);
    expect(() => initBaseline(p, [v("b.ts", "y")])).toThrow("already exists");
    expect(readBaseline(p)).toEqual([v("a.ts", "x")]);
  });
});
