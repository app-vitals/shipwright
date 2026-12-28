// Every skill that files patrol tasks applies the cron's open-task cap through
// the one shared script before its bulk POST. Content assertions only.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "..");
const skill = (name: string) =>
  readFileSync(join(PLUGIN, "skills", name, "SKILL.md"), "utf8");

/** Skill → the `--cron` value it passes to the script. */
const FIX_SKILLS: Record<string, string> = {
  "error-fix": '"$CRON_ID"',
  "security-fix": '"$CRON_ID"',
  "entropy-fix": "entropy-patrol",
  "duplication-fix": "duplication-patrol",
  "environments-fix": "environments",
  "test-fix": '"{origin-cron id}"',
};

/** The `bun …patrol-task-cap.ts …` command, continuation lines joined. */
function capCommand(body: string): string {
  const joined = body.replace(/\\\n\s*/g, "");
  return (
    joined
      .split("\n")
      .find((l) => /^\s*bun .*scripts\/patrol-task-cap\.ts/.test(l)) ?? ""
  );
}

for (const [name, cron] of Object.entries(FIX_SKILLS)) {
  describe(`${name} — open-task cap`, () => {
    const body = skill(name);

    it("calls the shared selection script for its cron", () => {
      const command = capCommand(body);
      expect(command).toContain(`--cron ${cron} `);
      for (const flag of ["--repo ", "--tasks ", "--out "])
        expect(command).toContain(flag);
    });

    it("selects before the bulk POST and posts only the selected tasks", () => {
      const select = body.indexOf("scripts/patrol-task-cap.ts");
      const post = body.search(/--data-binary @\S*selected/i);
      expect(select).toBeGreaterThan(-1);
      expect(post).toBeGreaterThan(select);
      expect(body.match(/--data-binary/g)).toHaveLength(1);
    });

    it("says how many were held back and records it", () => {
      expect(body).toContain("`summary`");
      expect(body).toMatch(/held back/i);
      expect(body).toContain('"capped"');
    });

    it("leaves held tasks for a later run", () => {
      expect(body).toMatch(/later run/i);
    });
  });
}

describe("bookkeeping for held tasks", () => {
  it.each(["error-fix", "security-fix"])(
    "%s links a finding only when its task was filed",
    (name) => {
      expect(skill(name)).toMatch(/only (for|to) (ids|tasks) in `filed`/);
      expect(skill(name)).toMatch(/held[^.]*no\s+`taskId`/);
    },
  );

  it("error-fix keeps a companion with its primary, companion first", () => {
    const body = skill("error-fix");
    expect(body).toContain('"capGroup": "error-{issue-id}"');
    expect(body).toMatch(/companion before its primary/i);
  });

  it("security-fix names severities so critical and high are always filed", () => {
    const body = skill("security-fix");
    expect(body).toContain('"capSeverity"');
    expect(body).toMatch(/critical and high[^.]*even when the cap is reached/i);
    expect(body).toMatch(/never cut by this limit/i);
  });

  it("entropy-fix orders its groups by severity", () => {
    expect(skill("entropy-fix")).toContain('"capSeverity"');
  });

  it("duplication-fix hands every chain task to the builder to continue chains", () => {
    const body = skill("duplication-fix");
    expect(body).toMatch(/duplication-tasks\.ts"[^\n]*\\\n\s*--existing /);
    expect(body).toContain("status=merged,done,deployed,released,cancelled");
    expect(body).toMatch(/partly filed chain/i);
  });

  it("test-fix caps cron runs only, in plan order", () => {
    const body = skill("test-fix");
    expect(body).toMatch(/standalone run[^.]*no cap/i);
    expect(body).toMatch(/plan order/i);
    expect(body).not.toContain("capSeverity");
  });

  it("test-readiness records and reports the rows held by the cap", () => {
    const body = skill("test-readiness");
    expect(body).toContain("`capped`");
    expect(body).toMatch(/open-task cap/i);
  });
});
