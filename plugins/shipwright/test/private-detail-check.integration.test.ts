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
