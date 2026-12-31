/**
 * Runs documented snippets in a real bash with a recording `curl`, to show an
 * empty or unfilled id stops the request.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PLUGIN = resolve(import.meta.dir, "..");
const bin = mkdtempSync(join(tmpdir(), "api-id-guard-"));
const calls = join(bin, "calls.log");
writeFileSync(
  join(bin, "curl"),
  `#!/usr/bin/env bash\necho "$@" >> "${calls}"\n`,
);
chmodSync(join(bin, "curl"), 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function snippet(file: string, needle: string): string {
  const md = readFileSync(join(PLUGIN, file), "utf8");
  const blocks = [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  const block = blocks.find((b) => b.includes(needle));
  if (!block) throw new Error(`no bash block with ${needle} in ${file}`);
  return block;
}

function run(script: string) {
  rmSync(calls, { force: true });
  const result = spawnSync("bash", ["-c", script], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      SHIPWRIGHT_TASK_STORE_URL: "http://store.invalid",
      SHIPWRIGHT_TASK_STORE_TOKEN: "test-token",
    },
    encoding: "utf8",
  });
  return {
    output: `${result.stdout}${result.stderr}`,
    sent: existsSync(calls) ? readFileSync(calls, "utf8") : "",
  };
}

const release = snippet(
  "references/patch/lane-shared.md",
  "/prs/$PR_RECORD_ID/release",
);

describe("release snippet", () => {
  it.each([
    ["an empty id", release.replace('"{PR_RECORD_ID}"', '""')],
    ["an unfilled placeholder", release],
  ])("sends nothing with %s", (_label, script) => {
    const { output, sent } = run(script);
    expect(sent).toBe("");
    expect(output).toContain("PR_RECORD_ID is empty - not sending request");
  });

  it("sends the request with a real id", () => {
    const { sent } = run(release.replace("{PR_RECORD_ID}", "rec123"));
    expect(sent).toContain("http://store.invalid/prs/rec123/release");
  });
});
