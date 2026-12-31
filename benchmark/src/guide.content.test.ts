/**
 * The benchmark guide and the Taskfile name the same benchmark commands, none
 * left out, and the guide can be found from where a reader starts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const names = (text: string, pattern: RegExp) =>
  [...new Set([...text.matchAll(pattern)].map((m) => m[1] as string))].sort();

const guide = () => read("docs/review-benchmark.md");
const tasks = () => names(read("Taskfile.yml"), /^ {2}(benchmark:[\w-]+):/gm);

describe("benchmark guide", () => {
  test("names exactly the Taskfile's benchmark commands", () => {
    expect(tasks().length).toBeGreaterThan(0);
    expect(names(guide(), /\b(benchmark:[a-z][\w-]*)/g)).toEqual(tasks());
  });

  test("shows how each is run", () => {
    expect(names(guide(), /\btask (benchmark:[\w-]+)/g)).toEqual(tasks());
  });

  test("goes from registering to checking to running", () => {
    const headings = names(guide(), /^## (.+)$/gm);
    for (const heading of ["Register", "Check", "Run"])
      expect(headings.some((h) => h.startsWith(heading))).toBe(true);
  });

  test("is in CLAUDE.md's reference list", () => {
    const reference = read("CLAUDE.md").split("\n## Reference\n")[1];
    expect(reference).toContain("**docs/review-benchmark.md**");
  });

  test("is linked from docs/extending.md", () => {
    expect(read("docs/extending.md")).toContain("](./review-benchmark.md)");
  });
});
