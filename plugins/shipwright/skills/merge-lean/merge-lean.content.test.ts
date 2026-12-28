import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const SPINE_PATH = join(import.meta.dir, "SKILL.md");
const DEFAULT_PATH = join(import.meta.dir, "..", "merge", "SKILL.md");
const REFERENCES_DIR = join(import.meta.dir, "..", "..", "references", "merge");
const REQUIRED_STEPS_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "references",
  "required-steps",
  "merge.json",
);

let spine: string;
let corpus: string;
let steps: { stepNumber: string }[];
let refFiles: string[];

/** Collapse whitespace so wrapped prose compares equal. */
function norm(s: string): string {
  return s.replace(/\s+/g, " ");
}

/** Text of one `## Step N:` / `### Na.` section of the spine. */
function stepBlock(stepNumber: string): string {
  const re = new RegExp(`^#{2,3} (Step )?${stepNumber}[.:]`, "m");
  const m = re.exec(spine);
  if (!m) return "";
  const rest = spine.slice(m.index + m[0].length);
  const end = rest.search(/^#{2,3} /m);
  return rest.slice(0, end === -1 ? undefined : end);
}

beforeAll(() => {
  spine = readFileSync(SPINE_PATH, "utf-8");
  refFiles = readdirSync(REFERENCES_DIR).filter((f) => f.endsWith(".md"));
  corpus = [
    spine,
    ...refFiles.map((f) => readFileSync(join(REFERENCES_DIR, f), "utf-8")),
  ].join("\n\n");
  steps = JSON.parse(readFileSync(REQUIRED_STEPS_PATH, "utf-8")).steps;
});

describe("merge-lean — spine shape", () => {
  it("is under 200 lines", () => {
    expect(spine.split("\n").length).toBeLessThan(200);
  });

  it("has name, description and the merge argument-hint", () => {
    const fm = spine.slice(0, spine.indexOf("---", 3));
    expect(fm).toContain("name: merge-lean");
    expect(fm).toContain("description:");
    expect(fm).toContain('argument-hint: "[org/repo#number | number]"');
  });

  it("is autonomous, scoped to merge only, and requires an explicit target", () => {
    expect(spine).toContain(
      "This command runs autonomously. Do not pause for user input unless pre-flight fails.",
    );
    expect(spine).toMatch(/does not run\s+canary or promote/);
    expect(spine).toContain("[silent]");
    expect(spine).toContain("[preclaim:{recordId}:{commitSha}]");
    expect(spine).toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
  });

  it("leaves the default merge skill in place", () => {
    expect(existsSync(DEFAULT_PATH)).toBe(true);
    expect(readFileSync(DEFAULT_PATH, "utf-8")).toContain("name: merge\n");
  });
});

describe("merge-lean — required steps", () => {
  it("has a block with a Proof line and [step-ran:N] for every merge.json step", () => {
    expect(steps.length).toBeGreaterThan(0);
    for (const { stepNumber } of steps) {
      const block = stepBlock(stepNumber);
      expect({ stepNumber, found: block !== "" }).toEqual({
        stepNumber,
        found: true,
      });
      expect(block).toContain("**Proof:**");
      expect(block).toContain(`[step-ran:${stepNumber}]`);
    }
  });
});

describe("merge-lean — references", () => {
  it("links every reference file from the spine and every link resolves", () => {
    expect(refFiles.length).toBeGreaterThan(0);
    for (const f of refFiles) {
      expect(spine).toContain(`../../references/merge/${f}`);
    }
    const links = [...spine.matchAll(/\]\(([^)\s]+)\)/g)]
      .map((m) => m[1].split("#")[0])
      .filter((t) => t !== "" && !/^[a-z]+:/i.test(t));
    for (const link of links) {
      expect({
        link,
        ok: existsSync(resolve(dirname(SPINE_PATH), link)),
      }).toEqual({
        link,
        ok: true,
      });
    }
  });
});

describe("merge-lean — consolidated references", () => {
  it("has exactly the pre-merge and merge-and-post reference files", () => {
    expect([...refFiles].sort()).toEqual(["merge-and-post.md", "pre-merge.md"]);
  });

  it("points each step's Mechanics link at its pre- or post-merge file", () => {
    const expected = {
      "1": "pre-merge.md",
      "2a": "pre-merge.md",
      "3b": "merge-and-post.md",
      "4": "merge-and-post.md",
      "5": "merge-and-post.md",
    };
    for (const [stepNumber, file] of Object.entries(expected)) {
      const links = [
        ...stepBlock(stepNumber).matchAll(
          /\]\(\.\.\/\.\.\/references\/merge\/([^)\s#]+)/g,
        ),
      ].map((m) => m[1]);
      expect({ stepNumber, links }).toEqual({ stepNumber, links: [file] });
      expect(existsSync(join(REFERENCES_DIR, file))).toBe(true);
    }
  });

  it("no longer ships the five pre-consolidation files", () => {
    for (const f of [
      "target-and-bundle-gate.md",
      "approval-and-checks.md",
      "claim-and-merge.md",
      "post-merge-ci.md",
      "handoff.md",
    ]) {
      expect({ f, exists: existsSync(join(REFERENCES_DIR, f)) }).toEqual({
        f,
        exists: false,
      });
    }
  });
});

describe("merge-lean — guardrails kept", () => {
  it("own-PRs-only, bundle gate skip-reasons and fail-closed lookup", () => {
    const own = norm(stepBlock("1a"));
    expect(own).toContain("login-identity.ts");
    expect(own).toContain("skip silently and stop");
    expect(own).toContain("only own PRs");
    const gate = stepBlock("1b");
    expect(gate).toContain(
      "[skip-reason:merge:bundle-unverified:{HEAD_BRANCH}]",
    );
    expect(gate).toContain(
      "[skip-reason:merge:bundle-incomplete:{HEAD_BRANCH}]",
    );
    expect(norm(gate)).toContain("fails closed");
  });

  it("approval uses select(. != null) and gates self-review on allowSelfReview", () => {
    const block = stepBlock("2a");
    expect(block).toContain("select(. != null)");
    expect(block).toContain("allowSelfReview");
    expect(norm(block)).toContain("is not approved.` and stop");
  });

  it("checks use is-ci-green.ts and fail closed on an empty run list", () => {
    const block = stepBlock("2b");
    expect(block).toContain("is-ci-green.ts");
    expect(norm(block)).toContain("an empty list is not green");
  });

  it("step 1 sets MERGE_ONLY=true when there is no pr_open task", () => {
    expect(stepBlock("1")).toContain("MERGE_ONLY=true");
  });

  it("claim: pre-claim fast path, merge phase, 409 stop", () => {
    const block = stepBlock("3a");
    expect(block).toContain("Pre-Claim Fast Path");
    expect(block).toContain("PRECLAIM_COMMIT_SHA");
    expect(block).toContain('phase: "merge"');
    expect(block).toContain("`409`");
  });

  it("squash merge never bypasses protection and never blocks the task", () => {
    const block = norm(stepBlock("3b"));
    expect(block).toContain("--squash");
    expect(block).toContain("never bypass branch protection");
    expect(block).toContain("never the task");
    expect(block).toContain("Never PATCH the task to `blocked`");
    expect(block).toContain("skip in merge-only mode");
  });

  it("post-merge watch: foreground poll, classifier, one rerun, block substring", () => {
    const block = norm(stepBlock("4"));
    expect(block).toContain("never a leading `sleep N`");
    expect(block).toContain("classify-ci-failure.ts");
    expect(block).toContain("rerun once");
    expect(block).toContain("Post-merge CI failed");
  });

  it("references keep the full mechanics", () => {
    const c = norm(corpus);
    expect(c).toContain("base branch policy prohibits the merge");
    expect(c).toContain("RERUN_IDS");
    expect(c).toContain("MERGE_ONLY");
    expect(c).toContain("Merge did not complete within 60 seconds");
  });
});
