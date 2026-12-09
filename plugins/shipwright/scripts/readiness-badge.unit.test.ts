import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { badgeAssets, badgeLine, rewriteBadgeLine } from "./readiness-badge";

const PLUGIN_ROOT = join(import.meta.dir, "..");

describe("rewriteBadgeLine", () => {
  const readme = "# Title\n\nSome text.\n";

  test("adds a badge line when none exists, near the top", () => {
    const out = rewriteBadgeLine(readme, 1);
    expect(out).toBe(`# Title\n\n${badgeLine(1)}\n\nSome text.\n`);
  });

  test("updates an existing badge line from Level 1 to Level 2 in place", () => {
    const v1 = rewriteBadgeLine(readme, 1, "https://example.com/d");
    const v2 = rewriteBadgeLine(v1, 2, "https://example.com/d");
    expect(v2).toContain("level-2.svg");
    expect(v2).not.toContain("level-1.svg");
    expect(
      v2.split("\n").filter((l) => l.includes("agent readiness")),
    ).toHaveLength(1);
    expect(v2.replace("Level 2", "Level 1").replace("level-2", "level-1")).toBe(
      v1,
    );
  });

  test("is idempotent", () => {
    const once = rewriteBadgeLine(readme, 3, "https://example.com/d");
    expect(rewriteBadgeLine(once, 3, "https://example.com/d")).toBe(once);
  });

  test("collapses duplicate badge lines to one", () => {
    const dup = `${badgeLine(1)}\n${badgeLine(1)}\n`;
    expect(rewriteBadgeLine(dup, 2).match(/agent readiness/g)).toHaveLength(1);
  });

  test("replaces only the badge when it shares a line with other badges", () => {
    const ci = "[![CI](https://example.com/ci.svg)](https://example.com/ci)";
    const lic = "![License](https://example.com/license.svg)";
    const shared = `# T\n\n${ci} ${badgeLine(1, "https://example.com/d")} ${lic}\n\nText.\n`;
    const out = rewriteBadgeLine(shared, 2, "https://example.com/d");
    expect(out).toBe(
      `# T\n\n${ci} ${badgeLine(2, "https://example.com/d")} ${lic}\n\nText.\n`,
    );
    expect(rewriteBadgeLine(out, 2, "https://example.com/d")).toBe(out);
  });

  test("keeps the badge's link wrapper choice from the new call", () => {
    const shared = `${badgeLine(1, "https://example.com/d")} ![X](x.svg)\n`;
    expect(rewriteBadgeLine(shared, 1)).toBe(`${badgeLine(1)} ![X](x.svg)\n`);
  });

  test("drops duplicate badges but keeps other content on their lines", () => {
    const other = "![CI](https://example.com/ci.svg)";
    const dup = `${badgeLine(1)}\n${other} ${badgeLine(1)}\n${badgeLine(1)}\ntext\n`;
    expect(rewriteBadgeLine(dup, 2)).toBe(`${badgeLine(2)}\n${other}\ntext\n`);
  });

  test("inserts at the top when there is no heading", () => {
    expect(rewriteBadgeLine("text\n", 0)).toBe(`${badgeLine(0)}\n\ntext\n`);
  });

  test("returns the README byte for byte with no level", () => {
    const odd = "# T\r\n\r\n  trailing  \n\n\n";
    expect(rewriteBadgeLine(odd, undefined)).toBe(odd);
    expect(rewriteBadgeLine(odd, null)).toBe(odd);
  });

  test("rejects out-of-range levels", () => {
    expect(() => rewriteBadgeLine(readme, 6)).toThrow();
    expect(() => rewriteBadgeLine(readme, 1.5)).toThrow();
  });
});

describe("badgeAssets", () => {
  const assets = badgeAssets();

  test("lists six images, one per level, that exist and are self-contained", () => {
    expect(assets.map((a) => a.level)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const a of assets) {
      const file = join(PLUGIN_ROOT, a.source);
      expect(existsSync(file)).toBe(true);
      const svg = readFileSync(file, "utf8");
      expect(svg).toContain(`Level ${a.level}`);
      expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
      expect(svg).not.toContain("href");
    }
  });

  test("names and generated line carry no account or repo identifier", () => {
    const text = [
      ...assets.flatMap((a) => [a.source, a.destination]),
      ...assets.map((a) => badgeLine(a.level)),
    ].join("\n");
    expect(text).not.toMatch(/shipwright|app-vitals|vitals|account|acct/i);
  });
});
