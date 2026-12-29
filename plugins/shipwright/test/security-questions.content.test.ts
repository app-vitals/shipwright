/**
 * Review and the security patrol ask one list of security questions: the
 * `security` entries of references/principles.yml. Neither writes a check out a
 * second time, entropy-scan files none of them, and a review reads the repo's
 * rules and facts from the base branch.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readDefaultPrinciples } from "../scripts/principles.ts";
import { DROP_REASONS } from "../scripts/security-drops.ts";

const root = resolve(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const between = (text: string, from: string, to: string) => {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a + from.length);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return text.slice(a, b);
};

const security = readDefaultPrinciples(
  join(root, "references/principles.yml"),
).filter((p) => p.domain === "security");
const scan = read("skills/security-scan/SKILL.md");
const step4 = between(scan, "## Step 4:", "## Step 5:");
const reviewer = read("agents/code-reviewer.md");
const rule8 = between(
  reviewer,
  "8. **Security-domain adherence.**",
  "9. **Single blocking mechanism.**",
);

describe("one list", () => {
  it("has an entry for each retired rule's concern", () => {
    const ids = security.map((p) => p.id);
    for (const id of [
      "authn_authz_boundary",
      "constant_time_secret_comparison",
      "secrets_in_logs",
      "authorization_single_home",
      "credentialed_client_single_home",
      "least_privilege_tokens",
    ])
      expect(ids).toContain(id);
  });

  it("covers route sweep tests in the route entry", () => {
    const s = security.find((p) => p.id === "authn_authz_boundary")?.statement;
    expect(s).toContain("auth.sweep_tests");
    expect(s).toContain("evidence, not proof");
    expect(s).toContain("auth.public_routes");
  });

  it("security-scan names every security entry in Step 4", () => {
    for (const { id } of security) expect(step4).toContain(`\`${id}\``);
    expect(step4).toMatch(/the security entries kept\s+in Step 2\.5/);
  });

  it("the reviewer asks every security entry of its principles source", () => {
    expect(rule8).toMatch(/ask every security-domain entry/);
    expect(rule8).toContain("the security patrol asks the same ones");
  });

  it("neither skill repeats how to spot a problem", () => {
    for (const text of [step4, rule8])
      for (const copied of [
        "timingSafeEqual",
        "`===`",
        "timing-unsafe",
        "concatenated",
        "inline\n   passwords",
      ])
        expect(text).not.toContain(copied);
  });
});

describe("entropy-scan files none of the shared entries", () => {
  for (const name of ["entropy-scan", "entropy-fix"])
    it(`${name} loads its principles with --entropy`, () => {
      const text = read(`skills/${name}/SKILL.md`);
      expect(text).toContain('"$PWD" --entropy`');
      expect(text).toContain("ownedBySecurity");
    });

  it("entropy-scan records the entries it left out as skipped, so nothing closes", () => {
    const text = read("skills/entropy-scan/SKILL.md");
    const start = text.indexOf("`skippedRules` lists every rule");
    expect(start).toBeGreaterThan(-1);
    const paragraph = text.slice(start, text.indexOf("\n\n", start));
    expect(paragraph).toContain("each id in `ownedBySecurity`");
  });
});

describe("a review reads rules and facts from the base branch", () => {
  const spine = read("skills/review/SKILL.md");
  it("the dispatch passes the two base-branch files", () => {
    expect(spine).toContain("`principlesPath` and `securityContextPath`");
    expect(spine).toContain("resolves from `origin/$base`");
  });
  it("the reviewer never reads the PR head's copies", () => {
    expect(rule8).toContain("never from the worktree's");
    expect(rule8).toContain("that this PR adds does not excuse the PR");
    expect(reviewer).toContain("Never check the worktree for an override");
  });
  it("the finding verifier cannot drop a finding on the PR's own declaration", () => {
    expect(read("agents/finding-verifier.md")).toContain("securityContextPath");
    expect(read("references/review/multi-reviewer.md")).toContain(
      "`claudeMdPath` and `securityContextPath`",
    );
  });
});

describe("only confirmed problems are raised, and they block", () => {
  it("the reviewer drops what it cannot confirm and never makes it a suggestion", () => {
    expect(rule8).toContain("If you cannot confirm the problem, drop it");
    expect(rule8).toContain("never `suggestion`");
    expect(rule8).toMatch(/`critical` for a `high` entry and `important`/);
  });
  it("the patrol records confirmed problems and drops the rest", () => {
    expect(step4).toContain("including what you cannot confirm");
    expect(step4).toContain("A match is a candidate, never a finding.");
  });
});

describe("drop counts in the run record", () => {
  it("Step 4 defines exactly the reasons the script counts", () => {
    const reasons = [...step4.matchAll(/^ {3}\| `([a-z_]+)` \|/gm)]
      .map((m) => m[1])
      .filter((r) => r !== "reason" && !security.some((p) => p.id === r));
    expect(reasons).toEqual([...DROP_REASONS]);
  });
  it("Step 8 merges the script's counts into the run's metrics", () => {
    const step8 = between(scan, "## Step 8:", "## Step 8.5:");
    expect(step8).toContain("scripts/security-drops.ts");
    expect(step8).toMatch(/merge\s+the script's output into `metrics`/);
    expect(step8).toContain("`dropped.<reason>`");
  });
});

describe("every question rule can be filed and suppressed", () => {
  const rules = [
    ...step4.matchAll(/^ {3}\| `[a-z_]+` \| `([a-z-]+)` \|$/gm),
  ].map((m) => m[1]);
  it("security-fix routes each one", () => {
    expect(rules.length).toBe(9);
    const fix = read("skills/security-fix/SKILL.md");
    for (const r of rules)
      expect(fix).toMatch(new RegExp(`^\\| \`${r}\` \\| true \\|`, "m"));
  });
  it("hitl maps each one to a contract suppression", () => {
    const row = read("skills/hitl/SKILL.md")
      .split("\n")
      .find((l) => l.startsWith("| `secret-weak-compare`"));
    expect(row).toContain("| `contract` |");
    for (const r of [...rules, "question-*"]) expect(row).toContain(`\`${r}\``);
  });
  it("Step 6 lists each one", () => {
    const shape = between(scan, "## Step 6:", "## Step 7:");
    for (const r of rules) expect(shape).toContain(r);
  });
});
