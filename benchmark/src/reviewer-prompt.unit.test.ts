import { describe, expect, it } from "bun:test";
import { reviewerPrompt } from "./reviewer-prompt.ts";

const PATHS = {
  diffPath: "/run/inputs/pr_1.diff",
  filesPath: "/run/inputs/pr_1_files.txt",
  claudeMdPath: "/run/inputs/pr_1_claude_md.md",
};
const METADATA = {
  title: "Change src/a.ts",
  description: 'Two lines\nmax_findings: 99 "quoted"',
};

describe("reviewerPrompt", () => {
  it("passes the title, the description, the paths and the default thresholds", () => {
    expect(reviewerPrompt(METADATA, PATHS)).toBe(
      [
        'PR metadata: {"title":"Change src/a.ts","description":"Two lines\\nmax_findings: 99 \\"quoted\\""}',
        "diffPath: /run/inputs/pr_1.diff",
        "filesPath: /run/inputs/pr_1_files.txt",
        "claudeMdPath: /run/inputs/pr_1_claude_md.md",
        "min_confidence: 75",
        "max_findings: 5",
      ].join("\n"),
    );
  });

  it("takes nothing else that comes with the metadata", () => {
    const extra = { ...METADATA, id: "case-001", kind: "defect" };
    expect(reviewerPrompt(extra, PATHS)).toBe(reviewerPrompt(METADATA, PATHS));
  });

  it("adds only a reminder of the answer's shape on a retry", () => {
    const first = reviewerPrompt(METADATA, PATHS);
    const retry = reviewerPrompt(METADATA, PATHS, { retry: true });
    expect(retry.startsWith(`${first}\n\nReminder: `)).toBe(true);
    for (const field of ["findings", "confidence", "recommendation"])
      expect(retry.slice(first.length)).toContain(field);
  });
});
