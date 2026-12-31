import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  agreement,
  type CheckFile,
  readCheckFile,
  writeCheckFile,
} from "./check-file.ts";
import type { Decision } from "./judge-findings.ts";
import { tempDir } from "./test-plugin.ts";

const scratch = realpathSync(tempDir());
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const identity = { version: "1", model: "m", promptHash: "h" };
const decisions: Decision[] = Array.from({ length: 30 }, (_, i) => ({
  key: `key-${String(i).padStart(2, "0")}`,
  question: "match",
  label: { file: "src/a.ts", lines: { start: 1, end: 1 }, description: "d" },
  finding: { file: "src/a.ts", line: 1, title: "t", description: "d" },
  diff: "diff",
  decision: "yes",
}));

const fill = (path: string, verdicts: (string | null)[]) => {
  const file = JSON.parse(readFileSync(path, "utf8")) as CheckFile;
  verdicts.forEach((verdict, i) => {
    (file.decisions[i] as { verdict: unknown }).verdict = verdict;
  });
  writeFileSync(path, JSON.stringify(file));
};

describe("the check file", () => {
  it("holds a sample with empty verdicts, the same each time", async () => {
    const path = join(scratch, "one.json");
    expect(await writeCheckFile(path, identity, decisions)).toBe(true);
    const file = readCheckFile(path) as CheckFile;
    expect(file.judge).toEqual(identity);
    expect(file.decisions).toHaveLength(20);
    expect(file.decisions.every((d) => d.verdict === null)).toBe(true);

    const other = join(scratch, "two.json");
    await writeCheckFile(other, identity, [...decisions].reverse());
    expect(readFileSync(other, "utf8")).toBe(readFileSync(path, "utf8"));
  });

  it("is never written over, so a person's record stays", async () => {
    const path = join(scratch, "kept.json");
    await writeCheckFile(path, identity, decisions);
    fill(path, ["agree"]);
    const before = readFileSync(path, "utf8");
    expect(await writeCheckFile(path, identity, decisions)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("is refused where git does not ignore it", async () => {
    const path = resolve(import.meta.dir, "check.json");
    await expect(writeCheckFile(path, identity, decisions)).rejects.toThrow(
      "git",
    );
    expect(readCheckFile(path)).toBeNull();
  });

  it("gives the agreement rate and sample size", async () => {
    const path = join(scratch, "rate.json");
    await writeCheckFile(path, identity, decisions);
    fill(path, ["agree", "agree", "disagree", "agree"]);
    expect(agreement(readCheckFile(path), decisions)).toEqual({
      checked: true,
      agreed: 3,
      sample: 4,
      rate: 0.75,
    });
  });

  it("is unchecked with no file or no verdict", async () => {
    expect(agreement(null, decisions)).toEqual({ checked: false });
    const path = join(scratch, "empty.json");
    await writeCheckFile(path, identity, decisions);
    expect(agreement(readCheckFile(path), decisions)).toEqual({
      checked: false,
    });
  });

  it("counts only verdicts on decisions of these scores", async () => {
    const path = join(scratch, "stale.json");
    await writeCheckFile(path, identity, decisions);
    fill(path, ["agree", "agree"]);
    const file = readCheckFile(path);
    const [first, second] = file?.decisions ?? [];
    const now = decisions.flatMap((d) => {
      if (d.key === first?.key) return [];
      return [d.key === second?.key ? { ...d, decision: "no" as const } : d];
    });
    expect(agreement(file, now)).toEqual({ checked: false });
  });

  it("refuses a verdict that is neither agree nor disagree", async () => {
    const path = join(scratch, "typo.json");
    await writeCheckFile(path, identity, decisions);
    fill(path, ["Agreed"]);
    expect(() => readCheckFile(path)).toThrow("agree or disagree");
  });
});
