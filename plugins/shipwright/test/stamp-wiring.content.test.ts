import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (f: string) => readFileSync(join(import.meta.dir, f), "utf-8");

describe("document registration sends the run stamp (quality-recording 4.2)", () => {
  it("prd registers its spec with the stamp", () => {
    const md = read("../skills/prd/SKILL.md");
    const line = md.split("\n").find((l) => l.startsWith("4a. "));
    expect(line).toContain("scripts/stamp.ts");
    expect(line).toContain("pluginVersion");
  });
  it("plan-session stamps the plan POST", () => {
    const md = read("../skills/plan-session/SKILL.md");
    expect(md).toContain('--argjson stamp "$STAMP_JSON"');
    expect(md).toContain("repos: $repos} + $stamp");
  });
  it("plan-session stamps the autonomous spec registration", () => {
    const md = read("../skills/plan-session/SKILL.md");
    expect(md).toContain('scripts/stamp.ts" --autonomous` (merge its');
  });
});

describe("review, hand-off and patch send the run stamp (one-shot-evidence 6.1)", () => {
  const refs = (f: string) => read(join("..", "references", f));
  it("review sends the stamp with the review pass via write-review-pass.ts", () => {
    const md = read("../skills/review/SKILL.md");
    expect(md).toContain("scripts/write-review-pass.ts");
    const ledger = refs("review/ledger-and-findings.md");
    expect(ledger).toContain("write-review-pass.ts");
    expect(ledger).toContain("stampModel");
  });
  it("dev-task hand-off sends the stamp in the one PATCH", () => {
    const md = refs("dev-task/handoff.md");
    expect(md).toContain("scripts/stamp.ts");
    expect(md).toContain("stampModel");
  });
  it("dev-task hand-off retries once without the stamp when an older store 400s on it", () => {
    const md = refs("dev-task/handoff.md");
    expect(md).toContain(
      `if [ "$PATCH_CODE" = 400 ] && grep -qE 'pluginVersion|stampModel' /tmp/task_patch_10a.json; then`,
    );
    expect(md).toContain(`jq -c 'del(.pluginVersion, .stampModel)' <<<"$BODY"`);
    expect(md).toContain("handoff aborted");
  });
  it("patch sends the stamp with the patch upsert, in both bodies", () => {
    expect(read("../skills/patch/SKILL.md")).toContain("scripts/stamp.ts");
    expect(refs("patch/lane-shared.md")).toContain("scripts/stamp.ts");
    expect(refs("patch/lane-ci.md")).toContain("scripts/stamp.ts");
  });
  it("a failed stamp never fails the run", () => {
    for (const f of [
      "review/ledger-and-findings.md",
      "dev-task/handoff.md",
      "patch/lane-shared.md",
    ]) {
      expect(refs(f)).toMatch(/stamp[\s\S]{0,300}(fails|without it)/i);
    }
  });
});
