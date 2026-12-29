import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("default results directory", () => {
  test("is ignored by git", () => {
    const proc = Bun.spawnSync(
      [
        "git",
        "check-ignore",
        "--no-index",
        "--quiet",
        `${DEFAULT_RESULTS_DIR}/run/record.json`,
      ],
      { cwd: REPO_ROOT, env: { ...process.env } },
    );

    expect(proc.exitCode).toBe(0);
  });
});
