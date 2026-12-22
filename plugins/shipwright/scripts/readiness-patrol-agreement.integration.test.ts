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
const HOOK = "bun run lint\ngitleaks protect --staged";
const CI_FULL =
  "jobs:\n  a:\n    steps:\n      - run: bun run lint\n      - run: bun run typecheck\n";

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
    ".github/workflows/ci.yml":
      "jobs:\n  a:\n    steps:\n      - run: bun run lint\n",
  },
  "go-unpinned": { "go.mod": "module x\n" },
  "rust-locked": {
    "Cargo.toml": "",
    "Cargo.lock": "",
    "rust-toolchain.toml": "",
  },
  // Regression: build tags on `go vet` are not a staged or canary deploy.
  "go-vet-canary-build-tag": {
    "go.mod": "module x\n",
    ".github/workflows/ci.yml":
      "jobs:\n  a:\n    steps:\n      - run: go vet -tags integration,canary ./...\n",
  },
  "compose-with-generic-test-step": {
    "package.json": PKG,
    "docker-compose.yml": "services: {}\n",
    ".github/workflows/ci.yml":
      "jobs:\n  a:\n    steps:\n      - run: docker compose up -d\n      - run: bun test\n",
  },
  "compose-with-smoke-step": {
    "package.json": PKG,
    "docker-compose.yml": "services: {}\n",
    ".github/workflows/ci.yml":
      "jobs:\n  a:\n    steps:\n      - run: docker compose up -d\n      - run: bun run smoke\n",
  },
  "compose-with-e2e-step": {
    "package.json": PKG,
    "docker-compose.yml": "services: {}\n",
    ".github/workflows/ci.yml":
      "jobs:\n  a:\n    steps:\n      - run: docker compose up -d\n      - run: bun run e2e\n",
  },
  "tracing-unrecognised-dependency": {
    "package.json": JSON.stringify({
      name: "x",
      dependencies: { "hotel-sdk": "1" },
    }),
  },
  "tracing-newrelic-dependency": {
    "package.json": JSON.stringify({
      name: "x",
      dependencies: { newrelic: "1" },
    }),
  },
  "error-tracking-java-pom": {
    "package.json": PKG,
    ".husky/pre-commit": HOOK,
    "pom.xml":
      "<project><dependencies><dependency><groupId>io.sentry</groupId><artifactId>sentry</artifactId></dependency></dependencies></project>",
  },
  "error-tracking-sentry-properties": {
    "package.json": PKG,
    "sentry.properties": "defaults.project=x\n",
  },
  "staging-then-production-pipeline": {
    "package.json": PKG,
    ".github/workflows/deploy.yml":
      "jobs:\n  staging:\n    environment: staging\n    steps:\n      - run: ./deploy staging\n  production:\n    needs: staging\n    environment: production\n    steps:\n      - run: ./deploy production\n",
  },
  "go-slog-in-source": {
    "go.mod": "module x\n",
    "main.go":
      'package main\n\nimport "log/slog"\n\nfunc main() { slog.Info("hi") }\n',
  },
  // No recognised toolchain: n/a results still file findings.
  "no-toolchain": {
    "README.md": "# x\n",
    ".tool-versions": "bun 1.3",
    ".husky/pre-commit": HOOK,
  },
};

/** Fixtures whose scorer result for a check is pinned, so a fixture cannot drift off its intent. */
const EXPECTED: Record<string, Record<string, "pass" | "fail" | "n/a">> = {
  "go-vet-canary-build-tag": { "staged-canary-deploy": "fail" },
  "compose-with-generic-test-step": { "preview-environment": "fail" },
  "compose-with-smoke-step": { "preview-environment": "pass" },
  "compose-with-e2e-step": { "preview-environment": "pass" },
  "tracing-unrecognised-dependency": { "tracing-metrics-instrumented": "fail" },
  "tracing-newrelic-dependency": { "tracing-metrics-instrumented": "pass" },
  "error-tracking-java-pom": { "error-tracking-configured": "pass" },
  "error-tracking-sentry-properties": { "error-tracking-configured": "pass" },
  "staging-then-production-pipeline": { "staged-canary-deploy": "pass" },
  "go-slog-in-source": { "structured-logging": "pass" },
  "no-toolchain": {
    "structured-logging": "n/a",
    "error-tracking-configured": "n/a",
    "tracing-metrics-instrumented": "n/a",
  },
};

describe("scorer and patrols agree on shared checks", () => {
  for (const [name, files] of Object.entries(FIXTURES)) {
    it(name, () => {
      const dir = fixture(files);
      const scored = runDetectors(dirReader(dir));
      const env = scanRepo(dirIO(dir)).map((f) => f.id);
      const entropy = scanBaseline(dir).map((f) => f.ruleId);

      for (const [check, want] of Object.entries(EXPECTED[name] ?? {})) {
        expect(scored[check]).toBe(want);
      }

      expect(env.includes("lockfile")).toBe(
        scored["dependencies-pinned"] === "fail",
      );
      expect(env.includes("tool-versions")).toBe(
        scored["tool-versions-pinned"] === "fail",
      );
      expect(entropy.includes("tooling_pre_commit")).toBe(
        scored["pre-commit-configured"] === "fail",
      );
      // The five shared environments checks file a finding for anything but a pass.
      const shared: Array<[string, string]> = [
        ["preview-environment", "preview-environment"],
        ["structured-logging", "structured-logging"],
        ["error-tracking", "error-tracking-configured"],
        ["tracing-metrics", "tracing-metrics-instrumented"],
        ["staged-canary", "staged-canary-deploy"],
      ];
      for (const [findingId, checkId] of shared) {
        expect(env.includes(findingId as never)).toBe(
          scored[checkId] !== "pass",
        );
      }
      // Entropy flags CI only when lint or type check is absent; the scorer's
      // combined check fails in exactly those cases.
      expect(entropy.includes("tooling_ci_lint_typecheck")).toBe(
        scored["ci-runs-lint-typecheck"] === "fail",
      );
    });
  }
});
