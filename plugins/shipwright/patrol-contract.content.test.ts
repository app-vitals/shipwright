// Every patrol skill states the patrol contract in its `## Patrol contract`
// section. Expected values come from the "Where the shipped crons stand" table
// in docs/patterns.md, so a drifted value or a new row fails here.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { READINESS_CATALOGUE } from "./scripts/readiness-catalogue.ts";

const PLUGIN = import.meta.dir;
const PATTERNS_DOC = readFileSync(
  join(PLUGIN, "../../docs/patterns.md"),
  "utf-8",
);

const SCORER = "agent-readiness";
// Pinned so a vanished table or row cannot make this file pass vacuously.
const PATROL_CRONS = [
  "docs-freshness",
  "duplication-patrol",
  "entropy-patrol",
  "environments",
  "error-patrol",
  "leak-patrol",
  "security-patrol",
  "test-readiness",
];
const PATROL_SKILLS = [
  "duplication-fix",
  "duplication-scan",
  "entropy-fix",
  "entropy-scan",
  "environments-fix",
  "environments-scan",
  "error-fix",
  "error-resolve",
  "error-scan",
  "leak-scan",
  "research-docs",
  "security-fix",
  "security-scan",
  "test-fix",
  "test-readiness",
];
// Skills that run the suppressions script.
const SUPPRESSION_SKILLS = [
  "duplication-fix",
  "duplication-scan",
  "entropy-fix",
  "entropy-scan",
  "security-fix",
  "security-scan",
];
// What each skill in the pattern flow must say about its own step.
const PATTERN_FLOW: Record<string, string> = {
  "duplication-fix": "empty",
  "duplication-scan": "proposed_pattern",
  "entropy-fix": "shrink",
  "entropy-scan": "pattern-check",
};

interface Row {
  cron: string;
  goal: string;
  scan: string;
  fix: string;
  metric: string;
  checks: string;
}

const backticked = (s: string): string[] =>
  [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

function parseTable(doc: string): Row[] {
  const section = doc.split("### Where the shipped crons stand")[1] ?? "";
  return section
    .split("\n")
    .filter((l) => l.startsWith("| `"))
    .map((line) => {
      const [first, scan, fix, metric, checks] = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      // "`cron`: goal", optionally with a "([link](url))" before the colon.
      const m = first.match(
        /^`([^`]+)`(?:\s*\(\[[^\]]*\]\([^)]*\)\))?:\s*(.+)$/,
      );
      if (!m) throw new Error(`unreadable patrol table row: ${line}`);
      return { cron: m[1], goal: m[2], scan, fix, metric, checks };
    });
}

const rows = parseTable(PATTERNS_DOC);
const patrols = rows.filter((r) => r.cron !== SCORER);

/** Skill names in a Scan or Fix cell: "`research-docs --auto`" -> research-docs. */
const skillsIn = (cell: string): string[] =>
  backticked(cell).map((t) => t.split(" ")[0]);
const skillRows = patrols.flatMap((row) =>
  [...new Set([...skillsIn(row.scan), ...skillsIn(row.fix)])].map((skill) => ({
    skill,
    row,
  })),
);

const skillText = (skill: string): string =>
  readFileSync(join(PLUGIN, "skills", skill, "SKILL.md"), "utf-8");

/** Lines of the `## Patrol contract` section, and the rest of the skill. */
function splitContract(text: string): { section: string[]; rest: string } {
  const lines = text.split("\n");
  const start = lines.indexOf("## Patrol contract");
  if (start === -1) return { section: [], rest: text };
  const length = lines
    .slice(start + 1)
    .findIndex((l) => /^(#{1,2} |---$)/.test(l));
  const end = length === -1 ? lines.length : start + 1 + length;
  return {
    section: lines.slice(start + 1, end),
    rest: [...lines.slice(0, start), ...lines.slice(end)].join("\n"),
  };
}

/** The one-line value of a contract element, failing when it is absent. */
function element(skill: string, name: string): string {
  const prefix = `- **${name}:** `;
  const found = splitContract(skillText(skill)).section.filter((l) =>
    l.startsWith(prefix),
  );
  if (found.length !== 1) {
    throw new Error(
      `${skill}: "## Patrol contract" needs exactly one "${prefix.trim()}" line, found ${found.length}`,
    );
  }
  return found[0].slice(prefix.length);
}

describe("docs/patterns.md patrol table", () => {
  it("lists every shipped patrol cron, plus the scorer", () => {
    expect(patrols.map((r) => r.cron).sort()).toEqual(PATROL_CRONS);
    expect(rows.find((r) => r.cron === SCORER)?.goal).toContain(
      "a scorer, not a patrol",
    );
  });

  it("names every patrol skill in its Scan and Fix columns", () => {
    expect(skillRows.map((s) => s.skill).sort()).toEqual(PATROL_SKILLS);
  });

  it("names only readiness checks that the row's cron owns", () => {
    for (const row of patrols) {
      for (const id of backticked(row.checks)) {
        const check = READINESS_CATALOGUE.find((c) => c.id === id);
        expect({ id, owner: check?.owner }).toEqual({
          id,
          owner: row.cron as never,
        });
      }
    }
  });
});

describe.each(skillRows)("$skill — patrol contract", ({ skill, row }) => {
  it("has one `## Patrol contract` section", () => {
    const headings = skillText(skill).match(/^## Patrol contract$/gm) ?? [];
    expect(headings.length).toBe(1);
  });

  it("states the goal", () => {
    expect(element(skill, "Goal")).toContain(`\`${row.cron}\`: ${row.goal}`);
  });

  it("states the scan", () => {
    const scan = element(skill, "Scan");
    expect(scan).toContain(row.scan);
    expect(scan).toContain("Changes no code");
  });

  it("states the fix", () => {
    expect(element(skill, "Fix")).toContain(row.fix);
  });

  it("states the ratchet metric", () => {
    const metric = element(skill, "Ratchet metric");
    if (row.metric === "None") expect(metric).toBe("None.");
    else expect(backticked(metric)).toEqual(backticked(row.metric));
  });

  it("states the readiness check", () => {
    const checks = element(skill, "Readiness check");
    if (row.checks === "None") expect(checks).toBe("None.");
    else
      expect(backticked(checks).sort()).toEqual(backticked(row.checks).sort());
  });

  it("states suppressions exactly when the skill consults them", () => {
    const { section, rest } = splitContract(skillText(skill));
    if (rest.includes("scripts/suppressions.ts")) {
      expect(element(skill, "Suppressions")).toContain(
        "`.shipwright/suppressions.yml`",
      );
    } else {
      expect(section.join("\n")).not.toContain("suppressions");
    }
  });
});

describe("patrol skills and suppressions", () => {
  it("are the ones known to run the suppressions script", () => {
    const consulting = PATROL_SKILLS.filter((s) =>
      splitContract(skillText(s)).rest.includes("scripts/suppressions.ts"),
    );
    expect(consulting).toEqual(SUPPRESSION_SKILLS);
  });
});

describe("pattern-flow skills", () => {
  it("are the entropy and duplication skills", () => {
    const inFlow = skillRows
      .map((s) => s.skill)
      .filter((s) => /^(entropy|duplication)-/.test(s))
      .sort();
    expect(inFlow).toEqual(Object.keys(PATTERN_FLOW).sort());
  });

  describe.each(Object.entries(PATTERN_FLOW))("%s", (skill, step) => {
    it("states the pattern and baseline flow", () => {
      const flow = element(skill, "Pattern flow");
      expect(flow).toContain("`.shipwright/patterns/");
      expect(flow).toContain("baseline");
      expect(flow).toContain(step);
    });
  });
});
