/**
 * duplication.md content tests — CVG-1.5 (renamed by RDY-6.1)
 *
 * Verifies docs/duplication.md documents the duplication-patrol system
 * end to end: what duplication-scan and duplication-fix do, the ledger
 * format (fingerprint, occurrence_count, consecutive_stable_runs, status),
 * the duplication suppressions registry format and how
 * to add/revise an entry, and the duplication-patrol system cron
 * (schedule, disabled-by-default, how to enable and scope it, and that
 * pattern tracking restarted from zero after the rename).
 *
 * Also verifies the root CLAUDE.md Reference section includes a one-line
 * entry pointing to docs/duplication.md.
 *
 * Content-assertion only: existsSync/readFileSync, no I/O beyond local file
 * reads.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSuppressions } from "../scripts/suppressions.ts";

// plugins/shipwright/test/ → repo root
const repoRoot = resolve(import.meta.dir, "..", "..", "..");

const duplicationDocPath = join(repoRoot, "docs", "duplication.md");
const claudeMdPath = join(repoRoot, "CLAUDE.md");

function readDuplicationDoc(): string {
  return readFileSync(duplicationDocPath, "utf8");
}

function readClaude(): string {
  return readFileSync(claudeMdPath, "utf8");
}

// ── File exists ─────────────────────────────────────────────────────────────

describe("duplication.md — file", () => {
  it("docs/duplication.md exists", () => {
    expect(existsSync(duplicationDocPath)).toBe(true);
  });
});

// ── Skills documented ────────────────────────────────────────────────────────

describe("duplication.md — skills", () => {
  it("mentions duplication-scan skill", () => {
    expect(readDuplicationDoc()).toContain("duplication-scan");
  });

  it("mentions duplication-fix skill", () => {
    expect(readDuplicationDoc()).toContain("duplication-fix");
  });

  it("documents what each skill does", () => {
    const doc = readDuplicationDoc();
    expect(doc.toLowerCase()).toMatch(/(report|survey)/);
  });
});

// ── Ledger format documented ─────────────────────────────────────────────────

describe("duplication.md — ledger format", () => {
  const ledgerFields = [
    "fingerprint",
    "occurrence_count",
    "consecutive_stable_runs",
    "status",
    "ready_to_propose",
    "tracking",
  ];

  for (const field of ledgerFields) {
    it(`documents ledger field: ${field}`, () => {
      expect(readDuplicationDoc()).toContain(field);
    });
  }

  it("states the ledger lives in the task store as PatrolFinding rows", () => {
    const doc = readDuplicationDoc();
    expect(doc).toContain("PatrolFinding");
    expect(doc).toContain("task store");
  });

  it("no longer describes the agent-local ledger", () => {
    const doc = readDuplicationDoc();
    expect(doc).not.toContain("agent workspace state");
    expect(doc).not.toContain("git-ignored");
  });

  it("documents docs/patrols/duplication.md as the readable file", () => {
    const doc = readDuplicationDoc();
    expect(doc).toContain("docs/patrols/duplication.md");
    expect(doc).toContain("check-patrol-docs.ts");
    expect(doc).toContain("150");
  });

  it("documents the one-time legacy import via the cron-run recorder", () => {
    const doc = readDuplicationDoc();
    expect(doc).toContain("cron-run-recorder.ts");
    expect(doc).toContain("--legacy-shape consolidation-ledger");
  });

  it("documents the required --repo flag", () => {
    expect(readDuplicationDoc()).toContain("--repo");
  });

  it("explains the Rule of Three promotion criteria", () => {
    const doc = readDuplicationDoc().toLowerCase();
    expect(doc).toMatch(/(occurrence_count|occurrence count).*3/);
    expect(doc).toMatch(/(consecutive_stable_runs|consecutive stable runs).*2/);
  });
});

// ── Decisions registry documented ────────────────────────────────────────────

describe("duplication.md — decisions registry", () => {
  const registryFields = [
    "rule: duplication",
    "match: { pattern:",
    "reason:",
    "expires",
  ];

  for (const field of registryFields) {
    it(`documents registry field: ${field}`, () => {
      expect(readDuplicationDoc()).toContain(field);
    });
  }

  it("mentions .shipwright/suppressions.yml and not the retired file", () => {
    expect(readDuplicationDoc()).toContain(".shipwright/suppressions.yml");
    expect(readDuplicationDoc()).not.toContain("duplication-decisions.md");
  });

  it("explains how to add an entry", () => {
    expect(readDuplicationDoc().toLowerCase()).toMatch(
      /(add|create|write|entry)/,
    );
  });

  it("explains how to revise an entry", () => {
    expect(readDuplicationDoc().toLowerCase()).toMatch(/(revise|edit|update)/);
  });
});

// ── Cron documented ──────────────────────────────────────────────────────────

describe("duplication.md — cron", () => {
  it("documents the duplication-patrol system cron, one task per repo", () => {
    const doc = readDuplicationDoc();
    expect(doc).toContain("`duplication-patrol`");
    expect(doc.toLowerCase()).toContain("system cron");
    expect(doc.toLowerCase()).toContain("one task per repo");
  });

  it("documents the cron schedule: 0 5 * * 1", () => {
    expect(readDuplicationDoc()).toContain("0 5 * * 1");
  });

  it("notes the cron is seeded disabled and how to enable it", () => {
    const lower = readDuplicationDoc().toLowerCase();
    expect(lower).toContain("disabled");
    expect(lower).toMatch(/(enable|toggle|opt-in)/);
  });

  it("no longer describes the agent-level cron or its preCheck", () => {
    const doc = readDuplicationDoc();
    expect(doc).not.toContain("-patrol-maintenance");
    expect(doc).not.toContain("check-patrol-scope");
    expect(doc).not.toContain("/admin/agents/{id}/crons");
  });

  it("notes the rename restarts pattern tracking from zero (RDY-6.1)", () => {
    const lower = readDuplicationDoc().toLowerCase();
    expect(lower).toContain("restarts from zero");
    expect(lower).toContain("no data is backfilled");
  });

  it("tells operators to enable and scope the new cron (RDY-6.1)", () => {
    const lower = readDuplicationDoc().toLowerCase();
    expect(lower).toContain("enable and scope");
  });

  it("names neither the retired cron id nor the retired skills", () => {
    const doc = readDuplicationDoc();
    for (const suffix of ["patrol", "scan", "fix"]) {
      expect(doc).not.toContain(`consolidation-${suffix}`);
    }
  });
});

// ── Root CLAUDE.md Reference section updated ─────────────────────────────────

describe("root CLAUDE.md", () => {
  it("Reference section includes a duplication.md entry", () => {
    const claude = readClaude();
    expect(claude).toContain("docs/duplication.md");
  });

  it("duplication.md entry is in the Reference section (after observability)", () => {
    const claude = readClaude();
    const refStart = claude.indexOf("## Reference");
    const duplicationLineIdx = claude.indexOf("docs/duplication.md", refStart);
    const observabilityLineIdx = claude.indexOf(
      "docs/observability.md",
      refStart,
    );

    expect(refStart).toBeGreaterThanOrEqual(0);
    expect(duplicationLineIdx).toBeGreaterThanOrEqual(0);
    expect(observabilityLineIdx).toBeGreaterThanOrEqual(0);
    // duplication.md line should come after observability.md line
    expect(duplicationLineIdx).toBeGreaterThan(observabilityLineIdx);
  });

  it("duplication.md entry follows the one-line bolded-path-then-summary style", () => {
    const claude = readClaude();
    const duplicationLine = claude
      .split("\n")
      .find(
        (line) =>
          line.includes("docs/duplication.md") &&
          line.includes("**docs/duplication.md**"),
      );

    expect(duplicationLine).toBeDefined();
    expect(duplicationLine).toContain("—");
  });
});

// ── Skills: per-repo, store-backed ledger (PCR-3.2) ──────────────────────────

const skillsDir = join(repoRoot, "plugins", "shipwright", "skills");
const scanSkill = (): string =>
  readFileSync(join(skillsDir, "duplication-scan", "SKILL.md"), "utf8");
const fixSkill = (): string =>
  readFileSync(join(skillsDir, "duplication-fix", "SKILL.md"), "utf8");
const LEGACY = "state/consolidation-ledger.json";

describe("duplication-scan — per-repo, store-backed (PCR-3.2)", () => {
  it("requires --repo and prints a usage error when it is missing", () => {
    const s = scanSkill();
    expect(s).toContain("--repo org/repo");
    expect(s).toMatch(/Usage: \/shipwright:duplication-scan --repo org\/repo/);
    expect(s.toLowerCase()).toContain("--repo is required");
    expect(scanSkill()).toContain("--repo");
  });

  it("reads prior findings from the store and upserts after the scan", () => {
    const s = scanSkill();
    expect(s).toContain("PatrolFinding");
    expect(s).toContain("cron-run-recorder.ts");
    expect(s).toContain("prior");
    expect(s).toContain("record");
    expect(s).toContain("duplication-patrol");
  });

  it("only mentions the legacy ledger path in the one-time import step", () => {
    const s = scanSkill();
    expect(s).toContain("--legacy-shape consolidation-ledger");
    // every mention of the legacy path sits inside the import step section
    const importStart = s.indexOf("## Step 2");
    const importEnd = s.indexOf("## Step 3");
    expect(importStart).toBeGreaterThan(-1);
    let idx = s.indexOf(LEGACY);
    while (idx !== -1) {
      expect(idx).toBeGreaterThan(importStart);
      expect(idx).toBeLessThan(importEnd);
      idx = s.indexOf(LEGACY, idx + 1);
    }
  });

  it("keeps the stabilization threshold unchanged", () => {
    const s = scanSkill();
    expect(s).toContain("occurrence_count >= 3");
    expect(s).toContain("consecutive_stable_runs >= 2");
  });

  it("writes docs/patrols/duplication.md, validated, PR only on material change", () => {
    const s = scanSkill();
    expect(s).toContain("docs/patrols/duplication.md");
    expect(s).toContain("check-patrol-docs.ts");
    expect(s).toContain("materiallyChanged");
    expect(s).toContain("150");
    expect(s.toLowerCase()).toContain("open patterns");
    expect(s).not.toContain("consolidation-report.md");
  });

  it("records exactly one run with metrics", () => {
    const s = scanSkill();
    expect(s.toLowerCase()).toContain("exactly one run");
    expect(s).toContain("metrics");
  });
});

describe("decisions registry path (RDY-6.1)", () => {
  for (const [name, read] of [
    ["duplication-scan", scanSkill],
    ["duplication-fix", fixSkill],
  ] as const) {
    it(`${name} reads only .shipwright/suppressions.yml, never .claude/shipwright/`, () => {
      const s = read();
      expect(s).toContain(".shipwright/suppressions.yml");
      expect(s).toContain("rule: duplication");
      expect(s).not.toContain("duplication-decisions");
      expect(s).not.toMatch(/\.claude\/shipwright\/[\w-]*decisions\.md/);
    });
  }
});

describe("duplication-fix — per-repo, three-way routing (PCR-3.2)", () => {
  it("requires --repo and prints a usage error when it is missing", () => {
    const s = fixSkill();
    expect(s).toContain("--repo org/repo");
    expect(s).toMatch(/Usage: \/shipwright:duplication-fix --repo org\/repo/);
    expect(s.toLowerCase()).toContain("--repo is required");
    expect(fixSkill()).toContain("--repo");
  });

  it("reads ready_to_propose patterns from PatrolFinding, not the legacy ledger or a report file", () => {
    const s = fixSkill();
    expect(s).toContain("PatrolFinding");
    expect(s).toContain("/patrol-findings");
    expect(s).toContain("ready_to_propose");
    expect(s).not.toContain(LEGACY);
    expect(s).not.toContain("consolidation-report.md");
  });

  it("documents the three routes: auto, review, plan", () => {
    const s = fixSkill();
    expect(s).toContain("**auto**");
    expect(s).toContain("**review**");
    expect(s).toContain("**plan**");
    expect(s).toContain("needs-review:");
    expect(s).toContain('"kind": "prd"');
    expect(s).toContain("docs/task-store.md");
  });

  it("maps multi-PR strangler-fig plans to the plan route and single-PR fixes to auto or review", () => {
    const lower = fixSkill().toLowerCase();
    expect(lower).toMatch(/several prs|multi-pr|multiple prs/);
    expect(lower).toMatch(/single[- ]pr/);
  });

  it("emits hitl: true only on the plan route", () => {
    const s = fixSkill();
    const trues = s.match(/"hitl": true/g) ?? [];
    expect(trues.length).toBe(1);
    expect(s).toContain('"hitl": false');
    expect(s).not.toMatch(/"hitl": <true \| false/);
    // the sole hitl: true sits in the same task body as kind prd
    const at = s.indexOf('"hitl": true');
    expect(s.slice(Math.max(0, at - 400), at + 100)).toContain('"kind": "prd"');
  });

  it("counts auto, review and plan separately in run metrics and records one run", () => {
    const s = fixSkill();
    expect(s).toContain("cron-run-recorder.ts");
    expect(s).toMatch(/auto.*review.*plan/s);
    expect(s).toContain("originKind");
    expect(s).toContain('"cron"');
  });
});

describe("repo .shipwright/suppressions.yml — migrated duplication decision", () => {
  const entries = () =>
    parseSuppressions(
      readFileSync(join(repoRoot, ".shipwright", "suppressions.yml"), "utf8"),
    );

  it("parses and keeps the no-abstraction-layer decision as a permanent duplication entry", () => {
    const entry = entries().find(
      (e) =>
        e.rule === "duplication" &&
        e.match.pattern === "No abstraction layer over Claude Code",
    );
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("false_positive");
    expect(entry?.expires).toBeUndefined();
    const reason = entry?.reason.toLowerCase() ?? "";
    expect(reason).toContain("abstraction layer");
    expect(reason).toContain("upgrad");
    expect(reason).toMatch(/revisit when/);
    expect(reason).toMatch(/second (agent )?(harness|provider|llm)/);
  });
});
