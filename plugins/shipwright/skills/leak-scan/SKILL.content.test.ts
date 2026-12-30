import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

let content = "";

beforeAll(() => {
  if (existsSync(SKILL_MD_PATH)) content = readFileSync(SKILL_MD_PATH, "utf-8");
});

describe("SKILL.md — file and frontmatter", () => {
  it("exists and has content", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
    expect(content.length).toBeGreaterThan(200);
  });

  it("has name and description frontmatter", () => {
    expect(content).toContain("name: leak-scan");
    expect(content).toMatch(/^description:/m);
  });
});

describe("SKILL.md — secret map and scan", () => {
  it("limits the secret map to secretKeys from the Shipwright API", () => {
    expect(content).toContain("/agents/$SHIPWRIGHT_AGENT_ID/envs");
    expect(content).toContain("secretKeys");
    expect(content).toContain("SHIPWRIGHT_AGENT_API_KEY");
  });

  it("scans transcripts since the last completed cron run's startedAt", () => {
    expect(content).toContain("scripts/leak-scan/patrol.ts");
    expect(content).toContain("/agents/$SHIPWRIGHT_AGENT_ID/crons");
    expect(content).toContain("startedAt");
    expect(content).toContain("~/.claude/projects");
  });
});

describe("SKILL.md — task filing and dedup", () => {
  it("files one HITL task per leaked var with metadata.leakPatrol", () => {
    expect(content).toContain("hitl: true");
    expect(content).toContain("metadata.leakPatrol");
    expect(content).toContain("agentId, envVar,");
    expect(content).toContain("assignee");
    expect(content).toContain("repo: null");
  });

  it("has no repo parameter", () => {
    expect(content).not.toContain("--repo");
    expect(content).not.toContain("app-vitals/shipwright");
    expect(content).not.toContain("--repo");
  });

  it("points the Human steps at rotate-leaked-key", () => {
    expect(content).toContain("Human steps");
    expect(content).toContain("rotate-leaked-key <task-id>");
  });

  it("says where to rotate each kind of value", () => {
    expect(content).toContain("### Where to rotate");
    expect(content).toContain("**Model sign-in** card");
    expect(content).toContain("Settings > Secrets");
    expect(content).toContain("deployment's own environment");
  });

  it("dedups on active tasks and remembers judged keys", () => {
    expect(content).toContain("already active");
    expect(content).toContain("already judged");
    expect(content).toContain("`cancelled` (false alarm) or\n  `done` (revoked)");
    expect(content).toContain("still in the agent's settings");
    expect(content).toContain("stops the run before anything is written");
  });
});

describe("SKILL.md — run log", () => {
  it("does not use the cron-run-recorder; the agent cron log is the record", () => {
    expect(content).not.toContain("cron-run-recorder");
    expect(content).toContain("leak-patrol");
    expect(content).toContain("--dry-run");
  });
});

describe("SKILL.md — secrets never exposed", () => {
  it("forbids printing or persisting secret values", () => {
    expect(content).toContain(
      "Never print, log, persist or post a secret value",
    );
    expect(content).toContain("never `env`/`printenv`");
  });
});

describe("merged command wrapper (commands/leak-scan.md folded into the skill)", () => {
  it("documents the --cron and --dry-run flags the wrapper listed", () => {
    expect(content).toContain("name: leak-scan");
    expect(content).toContain("--cron ID");
    expect(content).toContain("--dry-run");
  });
});
