import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewFilePrNumber } from "./review-file-retention-sweep.ts";

const PLUGIN = join(import.meta.dir, "../../../plugins/shipwright");
const reviewDir = join(PLUGIN, "references/review");
const sources = [
  join(PLUGIN, "skills/review/SKILL.md"),
  ...readdirSync(reviewDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => join(reviewDir, f)),
];

// pr_post_{pr}.json lives in /tmp, not state/reviews/ — out of sweep scope.
const OUT_OF_SCOPE = /^pr_post_/;

function perPrNames(text: string): string[] {
  const tokens = text.match(/\b(?:PR_REVIEW|pr)_[A-Za-z0-9_{}.-]*\{pr\}[A-Za-z0-9_{}.-]*/g) ?? [];
  const more = text.match(/\bpr_\{pr\}[A-Za-z0-9_{}.-]*/g) ?? [];
  return [...new Set([...tokens, ...more])]
    .map((t) => t.replace(/\.+$/, ""))
    .filter((t) => !OUT_OF_SCOPE.test(t));
}

describe("review skill per-PR file names are covered by the retention sweep", () => {
  const names = new Set(sources.flatMap((f) => perPrNames(readFileSync(f, "utf8"))));

  test("finds the known names (guards against a vacuous scan)", () => {
    for (const n of [
      "PR_REVIEW_{pr}.md",
      "pr_review_{pr}.json",
      "pr_{pr}_reviewer_{type}.json",
      "pr_{pr}_verifier.json",
      "pr_{pr}.diff",
      "pr_{pr}_files.txt",
      "pr_{pr}_claude_md.md",
      "pr_{pr}_siblings.txt",
    ]) {
      expect(names).toContain(n);
    }
  });

  for (const name of names) {
    test(`${name} is matched`, () => {
      const concrete = name.replace("{pr}", "123").replace("{type}", "code-reviewer").replace("{headRefOid}", "0123456789abcdef0123456789abcdef01234567");
      expect(reviewFilePrNumber(concrete)).toBe(123);
    });
  }
});
