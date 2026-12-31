import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sliceSteps } from "./requests.ts";
import { childEnv, claudeArgs, prepare, runCheck } from "./run.ts";
import { EXAMPLES } from "./score.ts";
import { PLUGIN_ROOT } from "./workspace.ts";

const { requests, workspaces } = prepare();
const [review, exempting, patrol] = requests;
afterAll(() => {
  for (const w of workspaces) rmSync(w.root, { recursive: true, force: true });
});
const pathIn = (prompt: string, key: string) =>
  readFileSync(prompt.match(new RegExp(`^- ${key}: (.+)$`, "m"))?.[1] ?? "", {
    encoding: "utf8",
  });

const reviewAnswer = JSON.stringify({
  findings: EXAMPLES.filter((e) => e.entry).map((e) => ({
    title: `problem [${e.entry}]`,
    file: e.file,
    severity: "critical",
    confidence: 95,
    category: "security",
  })),
});
const patrolAnswer = JSON.stringify({
  metrics: { new: 3, candidates: 5, dropped: 2, "dropped.check_present": 2 },
  findings: EXAMPLES.filter((e) => e.entry).map((e) => ({
    status: "open",
    detail: {
      rule: "r",
      findings: [{ file: e.file, description: `problem [${e.entry}]` }],
    },
  })),
});

describe("planted examples", () => {
  it("builds a repo that holds every example, added by the PR", () => {
    const changed = pathIn(review.prompt, "filesPath");
    for (const e of EXAMPLES) {
      expect(existsSync(join(review.cwd, e.file))).toBe(true);
      expect(changed).toContain(e.file);
    }
  });

  it("gives the review the base branch's facts when the PR exempts itself", () => {
    expect(
      readFileSync(join(exempting.cwd, ".shipwright/security.yml"), "utf8"),
    ).toContain("/customers");
    const facts = pathIn(exempting.prompt, "securityContextPath");
    expect(facts).toContain("path: /catalog");
    expect(facts).not.toContain("path: /customers");
    expect(pathIn(exempting.prompt, "principlesPath")).toMatch(
      /id: constant_time_secret_comparison\n(?! {4}disabled)/,
    );
  });

  it("gives the patrol the skill's own steps and no hint of what was planted", () => {
    const skill = readFileSync(
      join(PLUGIN_ROOT, "skills/security-scan/SKILL.md"),
      "utf8",
    );
    expect(patrol.prompt).toContain(
      sliceSteps(skill, ["4"]).replaceAll(
        `\${CLAUDE_PLUGIN_ROOT}`,
        PLUGIN_ROOT,
      ),
    );
    for (const r of requests)
      expect(r.prompt).not.toMatch(/planted|customers\.ts|partner-key/i);
  });

  it("fails loudly when a step it needs is renamed", () => {
    expect(() => sliceSteps("## Step 1: a\n", ["4"])).toThrow(/Step 4/);
  });
});

describe("runCheck", () => {
  it("passes on complete answers and prints the patrol's drop counts", async () => {
    const r = await runCheck(requests, async ({ name }) =>
      name === "patrol" ? patrolAnswer : reviewAnswer,
    );
    expect(r.ok).toBe(true);
    expect(r.text).toContain("dropped.check_present=2");
  });

  it("fails when one side finds nothing, answers prose or cannot be asked", async () => {
    for (const bad of [
      async () => '{"findings": []}',
      async () => "I looked and it is fine",
      async () => {
        throw new Error("not logged in");
      },
    ]) {
      const r = await runCheck(requests, async (q) =>
        q.name === "patrol" ? bad() : reviewAnswer,
      );
      expect(r.ok).toBe(false);
      expect(r.text).toContain("patrol: FAIL");
    }
  });
});

describe("the model call", () => {
  it("runs the plugin's own reviewer agent and drops agent credentials", () => {
    const args = claudeArgs(review, "sonnet");
    expect(args[args.indexOf("--agent") + 1]).toBe("shipwright:code-reviewer");
    expect(args[args.indexOf("--plugin-dir") + 1]).toBe(PLUGIN_ROOT);
    expect(
      childEnv({ PATH: "/bin", SHIPWRIGHT_TASK_STORE_URL: "x", GH_HOST: "x" }),
    ).toEqual({ PATH: "/bin" });
  });
});
