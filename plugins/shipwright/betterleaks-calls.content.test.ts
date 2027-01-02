import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Live validation sends the found secrets to their providers, so every command
// the plugin gives or documents must turn it off.
const ROOT = join(import.meta.dir, "../..");
const FILES = [
  ...new Bun.Glob("plugins/shipwright/**/*.{md,ts}").scanSync(ROOT),
  ...new Bun.Glob("docs/*.md").scanSync(ROOT),
].filter((f) => !f.includes("node_modules") && !f.endsWith(".test.ts"));

/** Each `betterleaks fs|git|stdin` command with its continuation lines. */
const CALL = /betterleaks"? (?:fs|git|stdin|dir|detect)\b(?:\\\n|[^\n`|])*/g;

const calls = FILES.flatMap((file) =>
  [...readFileSync(join(ROOT, file), "utf8").matchAll(CALL)].map(
    ([call]) => [file, call] as const,
  ),
);

describe("Betterleaks commands never validate found secrets", () => {
  it("finds the commands of every caller", () => {
    for (const name of ["security-scan", "hitl", "system-cron-triage"])
      expect(calls.some(([f]) => f.includes(`/skills/${name}/`))).toBe(true);
    expect(calls.some(([f]) => f.endsWith("leak-scan/patrol.ts"))).toBe(true);
  });

  it("reads a command to the end of its continuation lines", () => {
    const text = "betterleaks fs . --silent \\\n  --exit-code 0 \\\n  -v | jq .";
    expect(text.match(CALL)).toEqual([text.replace("| jq .", "")]);
  });

  it.each(calls)("%s: %s", (file, call) => {
    // security-scan collects its flags with `set --` first.
    const text = call.includes('"$@"')
      ? `${call} ${/^set -- .*$/m.exec(readFileSync(join(ROOT, file), "utf8"))?.[0]}`
      : call;
    expect(text).toContain("--validate=false");
    expect(text).toContain("--analyze=false");
    expect(text).not.toMatch(/\s-[a-z]*[va]\b/);
    expect(text).not.toMatch(/--(validate|analyze)(?!=false)/);
  });
});
