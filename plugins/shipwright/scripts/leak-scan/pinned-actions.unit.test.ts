import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { pinnedCommits } from "./pinned-actions.ts";

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const A = sha("a");
const B = sha("b");
const workflow = (...steps: string[]) =>
  `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${steps.map((s) => `      ${s}\n`).join("")}`;

describe("pinnedCommits", () => {
  it("reads a step's pin, with or without a subpath, quotes or a comment", () => {
    for (const line of [
      `- uses: acme/setup@${A}`,
      `- uses: acme/tools/cache/save@${A}`,
      `- uses: "acme/setup@${A}"`,
      `- uses: 'acme/setup@${A}' # v1.2.3`,
      `- uses: acme/setup@${A.toUpperCase()} # v1`,
    ])
      expect(pinnedCommits(workflow(line))).toEqual([A]);
  });

  it("reads reusable workflow jobs and composite action steps", () => {
    expect(
      pinnedCommits(
        `jobs:\n  call:\n    uses: acme/ci/.github/workflows/lint.yml@${A}\n`,
      ),
    ).toEqual([A]);
    expect(
      pinnedCommits(
        `name: x\nruns:\n  using: composite\n  steps:\n    - name: s\n      uses: acme/setup@${B}\n`,
      ),
    ).toEqual([B]);
  });

  it("takes no pin from comments, script text or other keys", () => {
    for (const text of [
      workflow(`# - uses: acme/setup@${A}`, "- run: true"),
      workflow("- run: |", `    uses: acme/setup@${A}`),
      workflow("- run: true", "  env:", `    uses: acme/setup@${A}`),
      workflow("- run: true", `  name: "uses: acme/setup@${A}"`),
      workflow("- uses: acme/setup@v1", `  with:`, `    ref: ${A}`),
      `env:\n  uses: acme/setup@${A}\n`,
    ])
      expect(pinnedCommits(text)).toEqual([]);
  });

  it("takes only a full commit id after owner/repo", () => {
    for (const ref of [
      `acme/setup@${A.slice(1)}`,
      `acme/setup@${A}0`,
      `acme@${A}`,
      `./local/action@${A}`,
      `docker://acme/image@${A}`,
      A,
    ])
      expect(pinnedCommits(workflow(`- uses: ${ref}`))).toEqual([]);
  });

  it("is empty for text that is not a workflow", () => {
    for (const text of ["", "jobs: [", "- a\n- b\n", "jobs:\n  x:\n", "42"])
      expect(pinnedCommits(text)).toEqual([]);
  });
});
