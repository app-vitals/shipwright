import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");
const COMMAND_MD_PATH = join(import.meta.dir, "../../commands/leak-scan.md");

let content = "";
let command = "";

beforeAll(() => {
  if (existsSync(SKILL_MD_PATH)) content = readFileSync(SKILL_MD_PATH, "utf-8");
  if (existsSync(COMMAND_MD_PATH))
    command = readFileSync(COMMAND_MD_PATH, "utf-8");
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

  it("scans transcripts since the last run via the recorder", () => {
    expect(content).toContain("scripts/leak-scan/patrol.ts");
    expect(content).toContain("scannedUntil");
    expect(content).toContain("~/.claude/projects");
  });
});

describe("SKILL.md — task filing and dedup", () => {
  it("files one HITL task per leaked var with metadata.leakPatrol", () => {
    expect(content).toContain("hitl: true");
    expect(content).toContain("metadata.leakPatrol");
    expect(content).toContain("agentId, envVar,");
    expect(content).toContain("app-vitals/shipwright");
  });

  it("points the Human steps at rotate-leaked-key", () => {
    expect(content).toContain("Human steps");
    expect(content).toContain("rotate-leaked-key <task-id>");
  });

  it("dedups on active tasks and refiles after closed/done/cancelled", () => {
    expect(content).toContain("already active");
    expect(content).toMatch(/`closed`, `done` or `cancelled`/);
  });
});

describe("SKILL.md — run recording", () => {
  it("records via the shared cron-run-recorder with default cron id leak-patrol", () => {
    expect(content).toContain("scripts/cron-run-recorder.ts");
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

describe("commands/leak-scan.md", () => {
  it("exists and invokes the skill", () => {
    expect(command).toContain("name: leak-scan");
    expect(command).toContain("Invoke the leak-scan skill.");
  });
});
