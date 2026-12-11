// Unit tests for build-review-inputs.ts — pure builder, merge-base check and
// writer driven by injected sources (no real git or filesystem).

import { describe, expect, it } from "bun:test";
import {
  buildReviewInputs,
  checkMergeBase,
  parseCliInput,
  resolveWorkspaceRoot,
  writeReviewInputs,
} from "./build-review-inputs";

const files: Record<string, string> = {
  "CLAUDE.md": "root rules",
  "src/CLAUDE.md": "src rules",
  "docs/CLAUDE.md": "docs rules (unrelated)",
};
const source = {
  diff: "diff --git a/src/a.ts b/src/a.ts\n+x\ndiff --git a/src/sub/b.ts b/src/sub/b.ts\n+y\n",
  changedFiles: ["src/a.ts", "src/sub/b.ts"],
  readFile: (p: string) => files[p] ?? null,
};

describe("buildReviewInputs", () => {
  it("returns the diff, exactly the changed paths and the nearest CLAUDE.md files", () => {
    const r = buildReviewInputs(source);
    expect(r.diff).toBe(source.diff);
    expect(r.changedFiles).toEqual(["src/a.ts", "src/sub/b.ts"]);
    expect(r.claudeMdBundle).toContain("## CLAUDE.md (root)\n\nroot rules");
    expect(r.claudeMdBundle).toContain("## CLAUDE.md (src)\n\nsrc rules");
    expect(r.claudeMdBundle).not.toContain("docs rules");
  });

  it("yields an empty bundle when no CLAUDE.md exists", () => {
    const r = buildReviewInputs({ ...source, readFile: () => null });
    expect(r.claudeMdBundle).toBe("");
  });
});

describe("checkMergeBase", () => {
  it("throws naming both counts at exactly 2x", () => {
    expect(() => checkMergeBase(4, 2)).toThrow(/4 changed files.*reports 2/);
  });
  it("passes below 2x", () => {
    expect(() => checkMergeBase(3, 2)).not.toThrow();
    expect(() => checkMergeBase(0, 0)).not.toThrow();
  });
});

describe("writeReviewInputs", () => {
  it("writes three files under the reviews dir and returns their paths", () => {
    const written: Record<string, string> = {};
    const dirs: string[] = [];
    const out = writeReviewInputs(
      buildReviewInputs(source),
      12,
      "/ws/state/reviews",
      {
        mkdirp: (d) => dirs.push(d),
        writeFile: (p, c) => {
          written[p] = c;
        },
      },
    );
    expect(dirs).toEqual(["/ws/state/reviews"]);
    expect(out).toEqual({
      diffPath: "/ws/state/reviews/pr_12.diff",
      filesPath: "/ws/state/reviews/pr_12_files.txt",
      claudeMdPath: "/ws/state/reviews/pr_12_claude_md.md",
      changedFileCount: 2,
    });
    expect(written["/ws/state/reviews/pr_12.diff"]).toBe(source.diff);
    expect(written["/ws/state/reviews/pr_12_files.txt"]).toBe(
      "src/a.ts\nsrc/sub/b.ts\n",
    );
    expect(written["/ws/state/reviews/pr_12_claude_md.md"]).toBe(
      buildReviewInputs(source).claudeMdBundle,
    );
  });
});

describe("parseCliInput", () => {
  it("rejects missing fields", () => {
    expect(() => parseCliInput('{"worktree":"/w"}')).toThrow();
  });
  it("rejects a missing or non-integer metadataChangedFiles", () => {
    expect(() =>
      parseCliInput('{"worktree":"/w","base":"main","pr":1}'),
    ).toThrow(/metadataChangedFiles/);
    expect(() =>
      parseCliInput(
        '{"worktree":"/w","base":"main","pr":1,"metadataChangedFiles":"2"}',
      ),
    ).toThrow(/metadataChangedFiles/);
  });
  it("accepts a full input", () => {
    expect(
      parseCliInput(
        '{"worktree":"/w","base":"main","pr":1,"metadataChangedFiles":2}',
      ).pr,
    ).toBe(1);
  });
});

describe("resolveWorkspaceRoot", () => {
  it("prefers workspaceRoot from the input over the env var", () => {
    expect(
      resolveWorkspaceRoot(
        { workspaceRoot: "/in" },
        { WORKSPACE_ROOT: "/env" },
      ),
    ).toBe("/in");
  });
  it("falls back to the WORKSPACE_ROOT env var", () => {
    expect(resolveWorkspaceRoot({}, { WORKSPACE_ROOT: "/env" })).toBe("/env");
  });
  it("throws when neither is set or the input value is empty", () => {
    expect(() => resolveWorkspaceRoot({}, {})).toThrow(
      /WORKSPACE_ROOT is not set/,
    );
    expect(() => resolveWorkspaceRoot({ workspaceRoot: "" }, {})).toThrow(
      /WORKSPACE_ROOT is not set/,
    );
  });
});
