import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dirReader } from "./agent-readiness-scorer.ts";
import { scanBaseline } from "./entropy-baseline.ts";
import { dirIO, scanRepo } from "./environments-scan.ts";
import { runDetectors } from "./readiness-detectors.ts";

const dirs: string[] = [];
function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "readiness-agreement-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PKG = JSON.stringify({ name: "x", devDependencies: { typescript: "5" } });
const CI_FULL = "jobs:\n  a:\n    steps:\n      - run: bun run lint\n      - run: bun run typecheck\n";

const FIXTURES: Record<string, Record<string, string>> = {
  bare: { "package.json": PKG, "tsconfig.json": "{}" },
  configured: {
    "package.json": PKG,
    "bun.lock": "",
    ".tool-versions": "bun 1.3",
    "tsconfig.json": "{}",
    ".husky/pre-commit": "bun run lint\ngitleaks protect --staged",
    ".github/workflows/ci.yml": CI_FULL,
  },
  "hook-file-without-content": {
    "package.json": PKG,
    "tsconfig.json": "{}",
    ".husky/pre-commit": "bun test",
  },
  "ci-lint-only": {
    "package.json": PKG,
    "tsconfig.json": "{}",
    ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: bun run lint\n",
  },
  "go-unpinned": { "go.mod": "module x\n" },
  "rust-locked": { "Cargo.toml": "", "Cargo.lock": "", "rust-toolchain.toml": "" },
};

describe("scorer and patrols agree on shared checks", () => {
  for (const [name, files] of Object.entries(FIXTURES)) {
    it(name, () => {
      const dir = fixture(files);
      const scored = runDetectors(dirReader(dir));
      const env = scanRepo(dirIO(dir)).map((f) => f.id);
      const entropy = scanBaseline(dir).map((f) => f.ruleId);

      expect(env.includes("lockfile")).toBe(scored["dependencies-pinned"] === "fail");
      expect(env.includes("tool-versions")).toBe(scored["tool-versions-pinned"] === "fail");
      expect(entropy.includes("tooling_pre_commit")).toBe(
        scored["pre-commit-configured"] === "fail",
      );
      // Entropy flags CI only when lint or type check is absent; the scorer's
      // combined check fails in exactly those cases.
      expect(entropy.includes("tooling_ci_lint_typecheck")).toBe(
        scored["ci-runs-lint-typecheck"] === "fail",
      );
    });
  }
});
