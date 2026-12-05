/**
 * Ban the retired tooltip mechanisms in the coding admin pages: the hover-only
 * header-tooltip/data-tip pair and page-local tooltip <style> blocks. Help is
 * rendered through the shared info tip (see help-catalogue.ts).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dirname;
const files = readdirSync(DIR).filter(
  (f) => f.endsWith(".ts") && !/\.test\.ts$/.test(f),
);

describe("admin/src/coding tooltip mechanism", () => {
  test("scans a non-empty set of source files", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  test.each(files)("%s uses no retired tooltip markup", (f) => {
    const src = readFileSync(join(DIR, f), "utf8");
    expect(src).not.toContain("header-tooltip");
    expect(src).not.toContain("data-tip");
    const styleBlocks = src.match(/<style[\s\S]*?<\/style>/gi) ?? [];
    for (const block of styleBlocks) {
      expect(block).not.toMatch(/tooltip|info-tip|cron-info|data-tip|\.tip\b/i);
    }
    expect(src).not.toContain(".cron-info");
  });
});
