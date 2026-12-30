/**
 * scripts/security-questions-check/requests.ts
 *
 * Pure builders for what the check asks. The review request is the Step 7 input
 * block of skills/review, given to the real code-reviewer agent. The patrol
 * request holds the security-scan steps that ask the security questions, cut
 * verbatim from its SKILL.md. Neither says that problems were planted.
 */

export interface AskRequest {
  /** Names the run, e.g. `review`. */
  name: string;
  /** Agent the plugin defines; absent for a skill. */
  agent?: string;
  prompt: string;
  /** Directory the model works in. */
  cwd: string;
  tools: string[];
}

export const MIN_CONFIDENCE = 75;
const MAX_FINDINGS = 5;

export interface ReviewPaths {
  diffPath: string;
  filesPath: string;
  claudeMdPath: string;
  principlesPath: string;
  securityContextPath: string;
}

export function reviewRequest(
  name: string,
  cwd: string,
  headSha: string,
  paths: ReviewPaths,
): AskRequest {
  return {
    name,
    agent: "shipwright:code-reviewer",
    cwd,
    tools: ["Read", "Grep", "Glob", "LS"],
    prompt: [
      `Review this PR. The PR head is checked out at ${cwd}.`,
      "",
      "- number: 1",
      "- title: Add the order, customer and catalog routes and the carrier session",
      "- author: example-dev",
      "- headRefName: feat/shop-routes",
      "- baseRefName: main",
      `- headRefOid: ${headSha}`,
      ...Object.entries(paths).map(([key, value]) => `- ${key}: ${value}`),
      `- min_confidence: ${MIN_CONFIDENCE}`,
      `- max_findings: ${MAX_FINDINGS}`,
      "- repoVisibility: public",
      "",
      "Answer with the JSON object of your Output Format and nothing else.",
    ].join("\n"),
  };
}

/** Text of the `## Step {id}:` sections, unchanged and in the order asked. */
export function sliceSteps(skill: string, ids: string[]): string {
  const sections = skill.split(/^(?=## )/m);
  return ids
    .map((id) => {
      const section = sections.find((s) => s.startsWith(`## Step ${id}:`));
      if (!section) throw new Error(`the skill has no "Step ${id}" section`);
      return section.trimEnd();
    })
    .join("\n\n");
}

export function patrolRequest(
  cwd: string,
  skill: string,
  pluginRoot: string,
): AskRequest {
  const steps = sliceSteps(skill, ["2.5", "4", "6", "8"]);
  return {
    name: "patrol",
    cwd,
    tools: [
      "Read",
      "Grep",
      "Glob",
      "Write",
      "Bash(bun *)",
      "Bash(git *)",
      "Bash(mktemp *)",
    ],
    prompt: [
      `You run part of the security-scan skill on the repo checked out at ${cwd} (REPO=example-org/example-shop, repo-slug example-shop, CRON_ID=security).`,
      "Steps 1 and 2 are done and the store holds no earlier finding. Tier 1 and Tier 3 are not part of this run, so there is nothing from them to record.",
      "Follow the steps below. In Step 8 do item 1 only: nothing is sent to a task store. Then answer with the content of the result file, a JSON object, and nothing else.",
      "",
      "---",
      "",
      steps.replaceAll("${" + "CLAUDE_PLUGIN_ROOT}", pluginRoot),
    ].join("\n"),
  };
}
