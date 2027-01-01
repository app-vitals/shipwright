import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Behaviour test for the review Step 10.4 RUN_CHECK gate in
 * references/review/private-detail-check.md. The fenced bash block that sets
 * RUN_CHECK is extracted verbatim and run under bash against a temp workspace.
 */

const PRIVATE_REF = join(
  import.meta.dir,
  "..",
  "references",
  "review",
  "private-detail-check.md",
);

/** The fenced bash block in private-detail-check.md that sets RUN_CHECK. */
function gateSnippet(): string {
  const raw = readFileSync(PRIVATE_REF, "utf-8");
  const gate = [...raw.matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .find((b) => b.includes("RUN_CHECK="));
  if (!gate) throw new Error("no RUN_CHECK block in private-detail-check.md");
  return gate;
}

const DISCLOSURE = "pr_review_{pr}.disclosure.{headRefOid}.json";

function runGate(prVis: string): { runCheck: string; staleRemoved: boolean } {
  const root = mkdtempSync(join(tmpdir(), "pdc-gate-"));
  try {
    const reviews = join(root, "state", "reviews");
    mkdirSync(reviews, { recursive: true });
    // A file left by an earlier run of this same head.
    writeFileSync(join(reviews, DISCLOSURE), '{"status":"rewritten"}');
    const r = Bun.spawnSync(
      ["bash", "-c", `${gateSnippet()}\nprintf '%s' "$RUN_CHECK"`],
      { env: { ...process.env, WORKSPACE_ROOT: root, PR_VIS: prVis } },
    );
    return {
      runCheck: r.stdout.toString().trim(),
      staleRemoved: !existsSync(join(reviews, DISCLOSURE)),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("private-detail-check.md — RUN_CHECK gate snippet, executed under bash", () => {
  const cases: [string, string, string][] = [
    ["public PR repo", "PUBLIC", "yes"],
    ["empty PR_VIS lookup (treated as public)", "", "yes"],
    ["PRIVATE PR repo", "PRIVATE", "no"],
    ["INTERNAL PR repo", "INTERNAL", "no"],
  ];

  for (const [name, prVis, expected] of cases) {
    it(`${name} -> ${expected}, and this head's earlier disclosure file is removed`, () => {
      const { runCheck, staleRemoved } = runGate(prVis);
      expect(runCheck).toBe(expected);
      expect(staleRemoved).toBe(true);
    });
  }
});

/**
 * The SIB_MODE line and the jq input filter from the fenced block that runs
 * check-review-disclosure.ts, run under bash: a missing siblings file or mode
 * line must leave `mode` out of the input so the script falls back to
 * SHIPWRIGHT_REVIEW_SIBLINGS (never a hard-coded `report`).
 */
function scriptInput(
  siblingsFirstLine: string | null,
): Record<string, unknown> {
  const raw = readFileSync(PRIVATE_REF, "utf-8");
  const block = [...raw.matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((m) => m[1] ?? "")
    .find((b) => b.includes("check-review-disclosure.ts"));
  if (!block) throw new Error("no check block in private-detail-check.md");
  const modeLine = block.split("\n").find((l) => l.startsWith("SIB_MODE="));
  const filter = block.match(/'(\{review: [^']*)'/)?.[1];
  if (!modeLine || !filter) throw new Error("no SIB_MODE line or jq filter");
  const root = mkdtempSync(join(tmpdir(), "pdc-mode-"));
  try {
    const reviews = join(root, "state", "reviews");
    mkdirSync(reviews, { recursive: true });
    writeFileSync(join(reviews, "review.json"), '{"body":"Verdict: APPROVE"}');
    if (siblingsFirstLine !== null)
      writeFileSync(
        join(reviews, "pr_{pr}_siblings.txt"),
        `${siblingsFirstLine}\nother/repo\n`,
      );
    const script = `${modeLine}\nprintf 'diff' | jq -c -Rs --slurpfile review "$WORKSPACE_ROOT/state/reviews/review.json" --arg repo o/r --arg root "$WORKSPACE_ROOT" --arg mode "$SIB_MODE" --argjson eligible null --argjson pr 12 '${filter}'`;
    const r = Bun.spawnSync(["bash", "-c", script], {
      env: { ...process.env, WORKSPACE_ROOT: root },
    });
    return JSON.parse(r.stdout.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("private-detail-check.md — mode passed to the script, executed under bash", () => {
  it("passes the siblings file's mode when it has one", () => {
    expect(scriptInput("# mode: enforce").mode).toBe("enforce");
  });

  it("passes the PR number, which keys the saved scan result", () => {
    expect(scriptInput(null).prNumber).toBe(12);
  });

  it("omits mode when the siblings file is missing", () => {
    const input = scriptInput(null);
    expect("mode" in input).toBe(false);
    expect(input.diff).toBe("diff");
  });

  it("omits mode when the siblings file has no mode line", () => {
    expect("mode" in scriptInput("other/repo")).toBe(false);
  });
});
