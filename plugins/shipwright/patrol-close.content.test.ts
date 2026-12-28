// Every patrol that self-closes tasks (patrol-self-cleanup-3.1) applies the one
// shared close rule, scripts/patrol-close.ts, from the skill that holds the
// scan result, and never restates the rule: the skill only builds the scan
// report (reported + skipped keys) and runs the script.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PATROLS } from "./scripts/patrol-close.ts";

const PLUGIN = import.meta.dir;
const skill = (name: string) =>
  readFileSync(join(PLUGIN, "skills", name, "SKILL.md"), "utf-8");

// [skill that runs the close rule, --patrol id, scan named in the report]
const APPLIERS = [
  ["environments-fix", "environments", "environments-scan"],
  ["security-scan", "security", "security-scan"],
  ["error-scan", "error", "error-scan"],
  ["entropy-fix", "entropy", "entropy-scan"],
] as const;

describe("patrol skills apply the shared close rule", () => {
  it("covers every patrol the close rule knows, and only those", () => {
    expect(APPLIERS.map(([, p]) => p).sort()).toEqual(
      Object.keys(PATROLS).sort(),
    );
  });

  for (const [name, patrol, scan] of APPLIERS) {
    describe(name, () => {
      const body = skill(name);

      it(`runs scripts/patrol-close.ts --patrol ${patrol}`, () => {
        expect(body).toMatch(
          new RegExp(
            String.raw`scripts/patrol-close\.ts" --patrol ${patrol} --repo `,
          ),
        );
      });

      it(`names ${scan} in the scan report it passes`, () => {
        expect(body).toMatch(
          new RegExp(`"?scan"?: "${scan}", "?outcome"?: "ok"`),
        );
      });

      it("passes the keys still reported and the keys not checked", () => {
        expect(body).toMatch(/reported/);
        expect(body).toMatch(/skipped/);
      });

      it("treats a non-zero exit as closing nothing, never as a failed run", () => {
        expect(body).toContain("A non-zero exit closed nothing");
      });

      it("never cancels a task itself", () => {
        expect(body).not.toMatch(/"status":\s*"cancelled"/);
        expect(body).not.toContain("close-unstarted");
      });
    });
  }

  it("fix skills skip closing on a dry run", () => {
    for (const name of ["environments-fix", "entropy-fix"]) {
      expect(skill(name)).toMatch(/Skip under `--dry-run`/);
    }
    expect(skill("entropy-fix")).toMatch(/Skip under `--dry-run` or `--rule`/);
  });

  it("scan skills pass --dry-run through so a dry run only lists", () => {
    for (const name of ["security-scan", "error-scan"]) {
      expect(skill(name)).toMatch(/pass `--dry-run`/);
    }
  });

  it("security-scan keeps tasks open for every check that did not run fully", () => {
    const body = skill("security-scan");
    for (const rule of [
      "gitleaks-secret",
      "grype-cve",
      "zizmor-lint",
      "image-cve",
      "osv-cve",
      "sast-finding",
    ]) {
      expect(body).toContain(`\`${rule}\``);
    }
    expect(body).toContain("`tools_skipped`");
    expect(body).toMatch(/inconclusive/);
  });

  it("security-scan never closes a credential task", () => {
    expect(skill("security-scan")).toContain(
      "always `gitleaks-secret` and `hardcoded-credential`",
    );
  });

  it("error-scan closes nothing when this repo's projects could not be attributed", () => {
    const body = skill("error-scan");
    expect(body).toContain("projectRepoMap");
    expect(body).toContain('skip\neverything (`["*"]`)');
    expect(body).toContain("--slurpfile map");
  });

  it("entropy-scan hands its partial rules to entropy-fix, and a missing list closes nothing", () => {
    expect(skill("entropy-scan")).toContain('"skippedRules"');
    expect(skill("entropy-scan")).toMatch(/Scan capped/);
    expect(skill("entropy-scan")).toContain("publishedSurfaceError");
    expect(skill("entropy-fix")).toContain('(.skippedRules // ["*"])');
  });
});
