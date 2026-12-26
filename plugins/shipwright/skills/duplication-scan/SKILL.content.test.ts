/**
 * duplication-scan content tests — DRU-1.1
 *
 * Verifies Step 1 ("Load the Suppressions (Accepted Duplication Debt)") cites the
 * shared decisions-registry pattern reference doc
 * (references/decisions-registry.md), the generic description of the schema
 * the duplication suppressions and test-readiness-decisions.md both follow.
 *
 * Content-assertion only: existsSync/readFileSync, no I/O beyond local file
 * reads.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

function readSkill(): string {
  return readFileSync(SKILL_MD_PATH, "utf8");
}

describe("duplication-scan — SKILL.md exists", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });
});

describe("duplication-scan — cites the shared decisions-registry reference doc", () => {
  it("Step 1 cites references/decisions-registry.md", () => {
    expect(readSkill()).toContain("references/decisions-registry.md");
  });
});

describe("duplication-scan — shipwright label on docs PR", () => {
  it("upserts the label before gh pr create and passes --label shipwright", () => {
    const content = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");
    const labelIdx = content.indexOf("gh label create shipwright");
    const prIdx = content.indexOf("gh pr create");
    expect(labelIdx).toBeGreaterThan(-1);
    expect(prIdx).toBeGreaterThan(labelIdx);
    expect(content).toContain("--force");
    expect(content).toContain("4F8EF7");
    expect(content).toContain("Opened by a Shipwright agent");
    expect(content).toContain("--label shipwright");
  });

  it("labels the PR with the literal cron:duplication-patrol cron label, upserted with --force before gh pr create", () => {
    const c = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");
    expect(c).toContain("gh label create cron:duplication-patrol");
    expect(c).toContain("8B5CF6");
    expect(c).toContain("--label cron:duplication-patrol");
    expect(c).not.toContain("cron:<id>");
    expect(c.indexOf("gh label create cron:duplication-patrol")).toBeLessThan(
      c.indexOf("gh pr create"),
    );
  });
});

describe("duplication-scan — partitioned survey (PSE-5.1)", () => {
  it("surveys one least-recently-covered partition per run", () => {
    const c = readSkill();
    expect(c).toContain("Pick one partition");
    expect(c).toContain("partition_coverage");
    expect(c).toContain("oldest timestamp");
  });
  it("records partition coverage metrics and machineState", () => {
    const c = readSkill();
    expect(c).toContain("partitions_total");
    expect(c).toContain("partitions_covered_recent");
    expect(c).toContain('"machineState": {...}');
  });
  it("result-file machineState bullet writes partition and coverage map back", () => {
    const c = readSkill();
    const start = c.indexOf("- `machineState`: `{");
    expect(start).toBeGreaterThan(-1);
    const end = c.indexOf("\n- `outcome`:", start);
    expect(end).toBeGreaterThan(start);
    const bullet = c.slice(start, end);
    expect(bullet).toContain('"partition": "{name covered this run}"');
    expect(bullet).toContain(
      '"partition_coverage": { "{partition}": "{ISO time last covered}" }',
    );
    expect(bullet).toContain(
      "the prior map from Step 3 with this run's partition set to the run's start time",
    );
    expect(bullet).toContain(
      "A run recorded as `failed` does not update the map",
    );
  });
  it("keeps the 150-line docs cap", () => {
    expect(readSkill()).toContain("capped at 150");
  });
});

describe("duplication-scan — canonical-home lens and rule-class promotion (PSE-5.2)", () => {
  const ledger = () =>
    readFileSync(
      join(import.meta.dir, "references", "ledger-schema.md"),
      "utf8",
    );

  it("adds a canonical-home lens for rule-like responsibilities", () => {
    const c = readSkill();
    expect(c).toContain("Canonical-home lens");
    expect(c).toContain("canonical home");
    expect(c).toContain("authorization and");
    expect(c).toContain("client and auth");
  });

  it("states rule 2/1 and utility 3/2 promotion in the skill and the ledger reference", () => {
    const skill = readSkill();
    expect(skill).toMatch(
      /`rule` class: `occurrence_count >= 2` and\s+`consecutive_stable_runs >= 1`/,
    );
    expect(skill).toMatch(
      /`utility` class: `occurrence_count >= 3` and\s+`consecutive_stable_runs >= 2`/,
    );
    const l = ledger();
    expect(l).toMatch(/\| `rule` \|.*\| `>= 2` \| `>= 1` \|/);
    expect(l).toMatch(/\| `utility` \|.*\| `>= 3` \| `>= 2` \|/);
  });

  it("keys the fingerprint on responsibility plus canonical home, not the file list", () => {
    expect(readSkill()).toContain(
      'sha256(normalized_responsibility + "|" + normalized_canonical_home)',
    );
    expect(readSkill()).not.toMatch(/sha256\([^)]*files/);
    expect(ledger()).toContain(
      'sha256(normalize(responsibility) + "|" + normalize(canonical_home))',
    );
    expect(ledger()).toContain("not** part of the key");
  });

  it("leaves existing findings in place, noted as legacy-keyed", () => {
    expect(readSkill()).toContain("legacy-keyed");
    expect(ledger()).toContain("Legacy-keyed findings");
  });
});

describe("duplication-scan — proposed_pattern on promotion", () => {
  const c = () => readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");

  it("drafts a proposed_pattern and validates it with the loader-backed script", () => {
    expect(c()).toContain("proposed_pattern");
    expect(c()).toContain("scripts/validate-proposed-pattern.ts");
  });

  it("drops invalid proposals with a note and never writes the draft to the repo", () => {
    expect(c()).toContain("proposed_pattern dropped:");
    expect(c()).toContain("Never write it to the repo");
  });

  it("keeps the docs file limited to ready_to_propose findings", () => {
    expect(c()).toContain("`ready_to_propose`\nfindings only");
  });
});
