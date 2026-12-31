import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_PATH = join(
  import.meta.dir,
  "SKILL.md",
);

let skill: string;

beforeAll(() => {
  skill = readFileSync(SKILL_PATH, "utf-8");
});

describe("error-resolve — resolving statuses (MPD-1.6)", () => {
  it("skill lists deployed and done as the only resolving statuses", () => {
    expect(skill).toContain(
      "`deployed` and `done` are the only resolving statuses",
    );
  });

  it("skill states merged, released and pr_open never resolve", () => {
    expect(skill).toMatch(/`merged`, `released` and `pr_open` never resolve/);
    expect(skill).toContain("published library");
  });

  it("skill (formerly also the command) states merged, released and pr_open never resolve", () => {
    expect(skill).toMatch(/`merged`, `released` and `pr_open` never/);
  });
});

describe("error-resolve SKILL.md — quiet close (system-cron-improvements-3.1)", () => {
  it("runs the quiet-close script, also on a dry run", () => {
    expect(skill).toContain('cli.ts" quiet --repo "$REPO" --cron "$CRON_ID"');
    expect(skill).toContain('--cron "$CRON_ID" --dry-run');
  });

  it("states the one exception to resolving only after a deployed fix", () => {
    expect(skill).toContain("one exception");
    expect(skill).toContain("went quiet");
    expect(skill).toContain("never as fixed");
  });

  it("counts quiet closes apart from fixed ones", () => {
    expect(skill).toContain('"quiet_closed":N');
  });
});

describe("error-resolve — reliability findings (system-cron-improvements-8.3)", () => {
  const step = () =>
    readFileSync(join(import.meta.dir, "SKILL.md"), "utf8").match(
      /## Step 7: Mark the Finding Resolved[\s\S]*?\n---/,
    )?.[0] ?? "";

  it("clears the task link and stamps resolvedAt, keeping the detail", () => {
    expect(step()).toContain("`reliability-`");
    expect(step()).toContain('"taskId":null');
    expect(step()).toContain("resolvedAt");
    expect(step()).toContain(".detail + {resolvedAt:");
  });
});
