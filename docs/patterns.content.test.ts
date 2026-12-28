// docs/patterns.md states the patrol contract and the pattern, baseline and
// suppressions flow. Each assertion is scoped to the section that owns it.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const doc = readFileSync(join(import.meta.dir, "patterns.md"), "utf-8");

/** Body of a `## ` section, up to the next `## ` heading. */
function section(title: string): string {
  const body = doc.split(`\n## ${title}\n`)[1];
  if (body === undefined) throw new Error(`missing section "## ${title}"`);
  return body.split("\n## ")[0];
}

/** The numbered list item starting with `prefix`. */
function item(title: string, prefix: string): string {
  const line = section(title)
    .split("\n")
    .find(
      (l) => /^\d+\. /.test(l) && l.replace(/^\d+\. /, "").startsWith(prefix),
    );
  if (!line)
    throw new Error(`"## ${title}" has no item starting with ${prefix}`);
  return line;
}

describe("docs/patterns.md — the patrol contract", () => {
  const TITLE = "The patrol contract";

  it.each([
    ["**A specific goal.**", "One thing it keeps true"],
    ["**Scan.**", "Changes no code"],
    ["**Fix.**", "Queues routed tasks"],
    ["**A ratchet metric.**", "may only move one way"],
    ["**A readiness check.**", "that the cron owns"],
  ])("states %s", (part, meaning) => {
    expect(item(TITLE, part)).toContain(meaning);
  });

  it("has exactly five parts", () => {
    const list = section(TITLE).split("\n###")[0];
    expect(list.match(/^\d+\. /gm)?.length).toBe(5);
  });
});

describe("docs/patterns.md — the pattern flow", () => {
  const TITLE = "Scan and fix flow";

  it.each([
    ["entropy-scan", "runs the patterns"],
    ["entropy-fix", "require the baseline to shrink"],
    ["duplication-scan", "`proposed_pattern`"],
    ["duplication-fix", "until the baseline is empty"],
  ])("states the step of %s", (skill, step) => {
    expect(item(TITLE, `[\`${skill}\`]`)).toContain(step);
  });

  it("says where patterns and baselines live", () => {
    const config = section("Where config lives");
    expect(config).toContain("| `.shipwright/patterns/<id>.yml` |");
    expect(config).toContain("| `.shipwright/patterns/baselines/<id>.json` |");
    expect(config).toContain("| `.shipwright/suppressions.yml` |");
  });
});

describe("docs/patterns.md — baselines and suppressions", () => {
  const TITLE = "Baselines only shrink";

  it.each([
    ["new violations fail", "| new | Not in the baseline | Fail |"],
    ["known violations pass", "| known | In the baseline | Pass |"],
    ["stale entries fail", "Fail until removed"],
    ["init only creates", "`--init-baseline` creates a baseline only"],
    ["update only removes", "removes stale entries. It never adds one"],
    ["a fix removes its entry", "removes the entry in the same PR"],
    [
      "suppressions skip the gate",
      "`suppressions` list does not affect the gate",
    ],
    ["suppressions hide findings", "It only hides patrol findings"],
    ["exemptions reach the gate", "`patternExemptions` list does"],
  ])("states that %s", (_name, text) => {
    expect(section(TITLE)).toContain(text);
  });
});
