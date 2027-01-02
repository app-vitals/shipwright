import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_PATROLS,
  AREAS,
  BUILT_IN_PATROLS,
  OUTCOMES,
} from "../../scripts/system-cron-triage.ts";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

let content = "";

beforeAll(() => {
  if (existsSync(SKILL_MD_PATH)) content = readFileSync(SKILL_MD_PATH, "utf-8");
});

/** The body of one `## ` section. */
function section(title: string): string {
  const start = content.indexOf(`\n## ${title}`);
  expect(start).toBeGreaterThan(-1);
  const end = content.indexOf("\n## ", start + 1);
  return content.slice(start, end === -1 ? undefined : end);
}

/** The cells of one row of the refile table, by its first cell. */
function refileRow(patrol: string): { ifClosed: string; prevent: string } {
  const row = section("Would it be filed again?")
    .split("\n")
    .find((line) => line.startsWith(`| ${patrol} |`));
  const [, , ifClosed = "", prevent = ""] = (row ?? "")
    .split("|")
    .map((cell) => cell.trim());
  return { ifClosed, prevent };
}

describe("SKILL.md — file and frontmatter", () => {
  it("has name and description frontmatter", () => {
    expect(content).toMatch(/^---\nname: system-cron-triage\n/);
    expect(content).toMatch(/^description:/m);
  });

  it("runs only with a person present, never from a cron", () => {
    expect(content).toContain("Runs only with a person present");
    expect(content).toContain("never started by a cron");
  });

  it("runs the triage script", () => {
    expect(content).toContain("scripts/system-cron-triage.ts");
  });
});

describe("SKILL.md — one item at a time", () => {
  it("holds one item per message, never grouped", () => {
    expect(content).toContain("One item per message, never grouped");
  });

  it("puts the question last", () => {
    expect(section("3. One message")).toContain(
      "The question is the LAST line",
    );
  });

  it("changes nothing without an answer to that item", () => {
    expect(content).toContain(
      "Nothing is closed, released, held or filed without an answer to that item",
    );
  });

  it("records before changing status, after a fresh read", () => {
    expect(content).toContain("re-read, record, change");
    expect(content).toContain("--expect-status");
  });
});

describe("SKILL.md — release and close", () => {
  it("keeps the Rule: line when rewriting a security or entropy task", () => {
    expect(content).toMatch(
      /security or entropy task[^\n]*keep its `Rule:` line/i,
    );
  });

  it("says whether the patrol would file it again before closing", () => {
    expect(content).toContain(
      "Before closing, FIRST say whether the patrol would file it again",
    );
  });

  it("lists how to prevent a refile for every patrol", () => {
    for (const patrol of [...BUILT_IN_PATROLS, ...AGENT_PATROLS]) {
      const { ifClosed, prevent } = refileRow(`\`${patrol}\``);
      expect(ifClosed).not.toBe("");
      expect(prevent).not.toBe("");
    }
    expect(refileRow("a custom cron").prevent).not.toBe("");
  });

  it("names the suppression that stops a refile", () => {
    for (const patrol of [
      "security-patrol",
      "entropy-patrol",
      "duplication-patrol",
    ]) {
      expect(refileRow(`\`${patrol}\``).prevent).toContain("suppression");
    }
    expect(refileRow("`environments`").prevent).toContain("waiver");
    expect(refileRow("`test-readiness`").prevent).toContain("decision entry");
  });

  it("says a duplication chain is filed again once all of it is closed", () => {
    expect(refileRow("`duplication-patrol`").ifClosed).toMatch(
      /^yes, as a new chain, once every task in the chain is closed/,
    );
  });

  it("says a live error is not filed again after a close", () => {
    const { ifClosed, prevent } = refileRow("`error-patrol`");
    expect(ifClosed).toMatch(/^no, not while the issue keeps occurring/);
    expect(ifClosed).toContain("14 days");
    expect(prevent).toContain("do not close");
  });

  it("checks the keys a leak task does not list before offering Close", () => {
    const check = section("2. Check before asking");
    expect(check).toMatch(/jq '[^']*\bkeyCount\b/);
    expect(check).toContain("do not offer Close until the rest are checked");
    expect(check).toContain("betterleaks fs");
    expect(check).toContain("gitleaks dir --redact");
  });
});

describe("SKILL.md — leaked keys", () => {
  const check = () => section("2. Check before asking");

  it("follows the list order and says why an item is early", () => {
    expect(section("1. Start")).toContain("in the order `list` gives");
    expect(section("1. Start")).not.toContain("Take the rest oldest first");
    expect(section("3. One message")).toContain("`early`");
  });

  it("decides a leak item from the evidence in its task", () => {
    expect(check()).toContain("Decide a leak item from this evidence");
    expect(check()).toMatch(
      /only when the task has no evidence[^.]*or the person\s+asks/,
    );
  });

  it("names every evidence field in the safe query", () => {
    const query = check().match(/jq '([^']*)'/)?.[1] ?? "";
    for (const field of [
      "programs",
      "names",
      "destinations",
      "length",
      "look",
      "missing",
      "inUse",
      "last4",
      "byName",
      "locationCount",
      "locations",
      "count",
      "example",
    ]) {
      expect(query).toMatch(new RegExp(`\\b${field}\\b`));
    }
    expect(query).toContain("Verdict|Open question|Recommendation");
  });

  it("never selects the whole metadata, facts or description", () => {
    const query = check().match(/jq '([^']*)'/)?.[1] ?? "";
    expect(query).not.toMatch(/\.metadata(?!\.leakPatrol)/);
    // `facts` is only read through `known`, which names each field.
    expect(query).not.toMatch(/\bfacts\s*[,}]/);
    expect(query).not.toMatch(/\.facts\b(?! \| known)/);
    expect(query.match(/\.description\b/g)).toHaveLength(1);
  });
});

describe("SKILL.md — matches the script", () => {
  it("lists exactly the script's outcomes", () => {
    const listed = [...section("4. Record").matchAll(/^\| `([a-z-]+)` \|/gm)]
      .map((m) => m[1] as string)
      .sort();
    expect(listed).toEqual([...OUTCOMES].sort());
  });

  it("lists exactly the script's improvement areas", () => {
    const line = content.match(/^Areas: (.+)\.$/m)?.[1] ?? "";
    expect([...line.matchAll(/`([a-z-]+)`/g)].map((m) => m[1])).toEqual([
      ...AREAS,
    ]);
  });
});

describe("SKILL.md — end of round and safety", () => {
  it("offers one plan-session in a changeable standing session", () => {
    expect(content).toContain("system-cron-improvements");
    expect(content).toContain("--session NAME");
    expect(content).toContain("plan-session");
    expect(content).toContain("only after that plan is filed");
  });

  it("names patrol metadata as a possible improvement, with limits", () => {
    expect(content).toContain("`leakPatrol`");
    expect(content).toContain("`errorPatrol`");
    expect(content).toContain("Use this sparingly");
    expect(content).toContain("never to copy text, counts or history");
  });

  it("never prints secrets or dumps leak metadata", () => {
    expect(content).toContain("Never print a secret value");
    expect(content).toContain("do not run `show` on a leak item");
  });

  it("names no repo or account", () => {
    expect(content).not.toContain("app-vitals");
  });
});
