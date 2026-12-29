/**
 * Unit tests for readiness-detectors.ts — pure logic over fixture file trees, no real I/O.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  type CheckResult,
  READINESS_CATALOGUE,
} from "./readiness-catalogue.ts";
import {
  DETECTORS,
  detectToolchains,
  patternAdoption,
  type ReadinessReader,
  runDetectors,
  runDetectorsWithReasons,
} from "./readiness-detectors.ts";

type Tree = Record<string, string>;

const reader = (tree: Tree): ReadinessReader => ({
  listFiles: () => Object.keys(tree),
  read: (p) => tree[p],
});

const run = (id: string, tree: Tree) => {
  const d = DETECTORS[id];
  if (!d) throw new Error(`no detector ${id}`);
  return d(reader(tree));
};

const lines = (n: number) => `${"x\n".repeat(n)}`;

const CI_TS = `
jobs:
  ci:
    steps:
      - run: bunx biome lint .
      - run: bun run typecheck
      - run: bun test
      - run: gitleaks detect
`;

const tsRepo: Tree = {
  "README.md": "# app\n\n```\nbun run build\nbun test\n```\n",
  "CLAUDE.md": "# hi",
  "package.json": JSON.stringify({
    dependencies: { pino: "1", "@sentry/node": "1", "@opentelemetry/api": "1" },
  }),
  "bun.lock": "",
  "tsconfig.json": "{}",
  "biome.json": "{}",
  ".husky/pre-commit": "bunx biome check --staged\ngitleaks protect --staged",
  ".nvmrc": "20",
  ".github/CODEOWNERS": "* @a",
  ".github/dependabot.yml": "",
  ".github/workflows/ci.yml": CI_TS,
  "src/a.ts": lines(10),
  "src/a.unit.test.ts": "",
  "e2e/login.spec.ts": "",
};

const goRepo: Tree = {
  "README.md": "# svc\nRun `go build ./...` then `go test ./...`.",
  "AGENTS.md": "",
  "go.mod": "module x\n\ngo 1.22",
  "go.sum": "",
  ".golangci.yml": "",
  ".github/workflows/ci.yml":
    "steps:\n  - run: golangci-lint run\n  - run: go test ./...\n",
  "main.go": 'package main\nimport "log/slog"\n',
  "main_test.go": "",
  "test/smoke/smoke_test.go": "",
};

describe("toolchain detection", () => {
  test("detects ts and go, and nothing for empty", () => {
    expect(detectToolchains(reader(tsRepo))).toEqual(["node"]);
    expect(detectToolchains(reader(goRepo))).toEqual(["go"]);
    expect(detectToolchains(reader({}))).toEqual([]);
    expect(
      detectToolchains(
        reader({
          "Cargo.toml": "",
          Makefile: "",
          Gemfile: "",
          "pom.xml": "",
          "pyproject.toml": "",
        }),
      ),
    ).toEqual(["rust", "java", "python", "ruby", "make"]);
  });
});

describe("TypeScript fixture", () => {
  const res = runDetectors(reader(tsRepo));
  test("passes everything it satisfies", () => {
    for (const id of [
      "readme-present",
      "linter-configured",
      "type-checker-configured",
      "unit-tests-exist",
      "agent-instructions-present",
      "build-test-documented",
      "dependencies-pinned",
      "formatter-configured",
      "pre-commit-configured",
      "tool-versions-pinned",
      "codeowners-present",
      "ci-runs-lint-typecheck",
      "ci-runs-tests",
      "smoke-e2e-layer-exists",
      "secret-scanning-ci",
      "dependency-automation",
      "structured-logging",
      "error-tracking-configured",
      "tracing-metrics-instrumented",
      "large-files-within-limit",
    ]) {
      expect([id, res[id]]).toEqual([id, "pass"]);
    }
  });
  test("fails what is missing", () => {
    expect(res["staged-canary-deploy"]).toBe("fail");
    expect(res["preview-environment"]).toBe("fail");
  });
});

describe("Go fixture", () => {
  const res = runDetectors(reader(goRepo));
  test("type checker is n/a for Go", () => {
    expect(res["type-checker-configured"]).toBe("n/a");
  });
  test("ci lint+typecheck needs only lint when no type checker applies", () => {
    expect(res["ci-runs-lint-typecheck"]).toBe("pass");
  });
  test("passes and fails per Go conventions", () => {
    expect(res["linter-configured"]).toBe("pass");
    expect(res["formatter-configured"]).toBe("pass");
    expect(res["dependencies-pinned"]).toBe("pass");
    expect(res["structured-logging"]).toBe("pass");
    expect(res["smoke-e2e-layer-exists"]).toBe("pass");
    expect(res["unit-tests-exist"]).toBe("pass");
    expect(res["build-test-documented"]).toBe("pass");
    expect(res["error-tracking-configured"]).toBe("fail");
    expect(res["pre-commit-configured"]).toBe("fail");
    expect(res["codeowners-present"]).toBe("fail");
  });
});

describe("n/a, not TypeScript assumptions", () => {
  test("plain JavaScript has no type checker -> n/a", () => {
    expect(
      run("type-checker-configured", { "package.json": "{}", "index.js": "" }),
    ).toBe("n/a");
  });
  test("TypeScript sources without tsconfig -> fail", () => {
    expect(
      run("type-checker-configured", { "package.json": "{}", "index.ts": "" }),
    ).toBe("fail");
  });
  test("python without mypy fails, with mypy passes", () => {
    expect(run("type-checker-configured", { "pyproject.toml": "" })).toBe(
      "fail",
    );
    expect(
      run("type-checker-configured", { "pyproject.toml": "[tool.mypy]\n" }),
    ).toBe("pass");
  });
  test("no toolchain -> language-specific checks are n/a", () => {
    const empty: Tree = { "README.md": "x" };
    for (const id of [
      "linter-configured",
      "type-checker-configured",
      "dependencies-pinned",
      "formatter-configured",
      "structured-logging",
      "error-tracking-configured",
      "tracing-metrics-instrumented",
      "ci-runs-lint-typecheck",
      "large-files-within-limit",
    ]) {
      expect([id, run(id, empty)]).toEqual([id, "n/a"]);
    }
  });
  test("ci with lint but no typecheck fails for a typed-checkable repo", () => {
    expect(
      run("ci-runs-lint-typecheck", {
        "package.json": "{}",
        "tsconfig.json": "{}",
        ".github/workflows/ci.yml": "run: eslint .",
      }),
    ).toBe("fail");
  });
});

describe("individual detectors", () => {
  test("readme / instructions / codeowners variants", () => {
    expect(run("readme-present", { "readme.rst": "" })).toBe("pass");
    expect(run("readme-present", { "docs/README.md": "" })).toBe("fail");
    expect(run("agent-instructions-present", { "AGENTS.md": "" })).toBe("pass");
    expect(run("codeowners-present", { CODEOWNERS: "" })).toBe("pass");
  });
  test("build-test-documented requires both commands", () => {
    expect(
      run("build-test-documented", { "README.md": "run `make build`" }),
    ).toBe("fail");
    expect(
      run("build-test-documented", {
        "CLAUDE.md": "`cargo build` and `cargo test`",
      }),
    ).toBe("pass");
  });
  test("dependencies-pinned: missing lockfile fails, requirements with == passes", () => {
    expect(run("dependencies-pinned", { "package.json": "{}" })).toBe("fail");
    expect(
      run("dependencies-pinned", { "requirements.txt": "flask==2.0\n" }),
    ).toBe("pass");
    expect(run("dependencies-pinned", { "requirements.txt": "flask\n" })).toBe(
      "fail",
    );
    expect(
      run("dependencies-pinned", { "Cargo.toml": "", "Cargo.lock": "" }),
    ).toBe("pass");
  });
  test("tool versions: devcontainer and Dockerfile count", () => {
    expect(
      run("tool-versions-pinned", { ".devcontainer/devcontainer.json": "{}" }),
    ).toBe("pass");
    expect(run("tool-versions-pinned", { Dockerfile: "" })).toBe("pass");
    expect(run("tool-versions-pinned", { "a.txt": "" })).toBe("fail");
  });
  test("dependency automation needs an update bot, not a scanner", () => {
    expect(run("dependency-automation", { "renovate.json": "{}" })).toBe(
      "pass",
    );
    expect(run("dependency-automation", { ".github/dependabot.yml": "" })).toBe(
      "pass",
    );
    expect(
      run("dependency-automation", {
        ".github/workflows/a.yml": "run: cargo audit",
      }),
    ).toBe("fail");
    expect(run("dependency-automation", {})).toBe("fail");
  });
  test("cve-scan-ci passes on a recognised scanner, allowed to fail or not", () => {
    expect(
      run("cve-scan-ci", { ".github/workflows/a.yml": "run: cargo audit" }),
    ).toBe("pass");
    expect(
      run("cve-scan-ci", {
        ".github/workflows/a.yml":
          "- run: osv-scanner .\n  continue-on-error: true\n",
      }),
    ).toBe("pass");
    expect(
      run("cve-scan-ci", {
        ".github/workflows/a.yml": "uses: anchore/scan-action\nrun: grype img",
      }),
    ).toBe("pass");
  });
  test("cve-scan-ci ignores Trivy and update bots; the two checks are independent", () => {
    expect(
      run("cve-scan-ci", { ".github/workflows/a.yml": "run: trivy fs ." }),
    ).toBe("fail");
    expect(run("cve-scan-ci", { "renovate.json": "{}" })).toBe("fail");
    expect(run("cve-scan-ci", {})).toBe("fail");
    const scannerOnly = { ".github/workflows/a.yml": "run: npm audit" };
    expect([
      run("cve-scan-ci", scannerOnly),
      run("dependency-automation", scannerOnly),
    ]).toEqual(["pass", "fail"]);
    const botOnly = { ".github/dependabot.yml": "" };
    expect([
      run("cve-scan-ci", botOnly),
      run("dependency-automation", botOnly),
    ]).toEqual(["fail", "pass"]);
  });
  test("security-contract-present passes only on a valid .shipwright/security.yml", () => {
    const f = ".shipwright/security.yml";
    expect(run("security-contract-present", { [f]: "version: 1\n" })).toBe(
      "pass",
    );
    expect(run("security-contract-present", {})).toBe("fail");
    expect(run("security-contract-present", { [f]: "notes: x\n" })).toBe(
      "fail",
    );
    expect(run("security-contract-present", { [f]: "version: [" })).toBe(
      "fail",
    );
    expect(
      run("security-contract-present", { "SECURITY.md": "# policy" }),
    ).toBe("fail");
  });
  test("sast-scan-ci needs a recognised tool and a named SARIF artifact in one workflow", () => {
    const wf = (body: string) => ({ ".github/workflows/sast.yml": body });
    const upload =
      "      - uses: actions/upload-artifact@v4\n        with:\n          name: sast-report\n          path: results.sarif\n";
    expect(
      run(
        "sast-scan-ci",
        wf(
          `jobs:\n  a:\n    steps:\n      - run: semgrep --sarif -o results.sarif\n${upload}`,
        ),
      ),
    ).toBe("pass");
    expect(
      run(
        "sast-scan-ci",
        wf("jobs:\n  a:\n    steps:\n      - run: semgrep ci\n"),
      ),
    ).toBe("fail");
    expect(run("sast-scan-ci", wf(`jobs:\n  a:\n    steps:\n${upload}`))).toBe(
      "fail",
    );
    expect(run("sast-scan-ci", {})).toBe("fail");
  });
  test("preview-environment needs entry point and a CI job using it", () => {
    const entry = { "docker-compose.yml": "" };
    expect(run("preview-environment", entry)).toBe("fail");
    expect(
      run("preview-environment", {
        ...entry,
        ".github/workflows/p.yml":
          "run: docker compose up -d\nrun: bun run e2e",
      }),
    ).toBe("pass");
    expect(
      run("preview-environment", {
        ".github/workflows/p.yml": "run: docker compose up\nrun: test",
      }),
    ).toBe("fail");
  });
  test("preview-environment: bring-up plus smoke/e2e in one workflow passes; bare 'preview' fails", () => {
    const entry = { "docker-compose.yml": "" };
    expect(
      run("preview-environment", {
        ...entry,
        ".github/workflows/p.yml":
          "run: docker compose up -d\nrun: bun run smoke",
      }),
    ).toBe("pass");
    expect(
      run("preview-environment", {
        ...entry,
        ".github/workflows/p.yml": "name: preview\nrun: bun test",
      }),
    ).toBe("fail");
    expect(
      run("preview-environment", {
        ...entry,
        ".github/workflows/p.yml": "name: preview\nrun: bun run e2e",
      }),
    ).toBe("fail");
    // Bring-up and smoke in different workflows do not count.
    expect(
      run("preview-environment", {
        ...entry,
        ".github/workflows/a.yml": "run: docker compose up -d",
        ".github/workflows/b.yml": "run: bun run smoke",
      }),
    ).toBe("fail");
  });
  test("staged-canary-deploy: bare 'canary' word and single-environment deploys fail", () => {
    expect(
      run("staged-canary-deploy", { "config/labels.yaml": "tags: [canary]\n" }),
    ).toBe("fail");
    expect(
      run("staged-canary-deploy", {
        ".github/workflows/d.yml": "name: deploy canary",
      }),
    ).toBe("fail");
    expect(
      run("staged-canary-deploy", {
        ".github/workflows/d.yml": "environment: production\nrun: deploy",
      }),
    ).toBe("fail");
  });
  test("staged-canary-deploy: rollout resource or distinct staged environments pass", () => {
    expect(
      run("staged-canary-deploy", { "k8s/r.yaml": "kind: Rollout\n" }),
    ).toBe("pass");
    expect(
      run("staged-canary-deploy", {
        ".github/workflows/d.yml":
          "environment: staging\nenvironment: production",
      }),
    ).toBe("pass");
  });
  test("staged-canary-deploy: staging+production in lockfile/OpenAPI/compose does not pass", () => {
    const both =
      "servers:\n  - url: https://staging.example.com\n  - url: https://production.example.com\n";
    expect(
      run("staged-canary-deploy", {
        "package.json": '{"name":"app"}',
        "pnpm-lock.yaml": "staging-utils@1.0.0:\n  production-deps@2.0.0:\n",
        "openapi.yaml": both,
        "docker-compose.yml": both,
      }),
    ).toBe("fail");
  });
  test("staged-canary-deploy: staging+production in deploy-ish paths passes", () => {
    const both = "env: staging\n---\nenv: production\n";
    expect(run("staged-canary-deploy", { "deploy/values.yaml": both })).toBe(
      "pass",
    );
    expect(
      run("staged-canary-deploy", { "helm/app/values-envs.yaml": both }),
    ).toBe("pass");
    expect(run("staged-canary-deploy", { "k8s/overlays.yml": both })).toBe(
      "pass",
    );
    expect(
      run("staged-canary-deploy", {
        "main.tf": 'workspace = "staging"\n# production\n',
      }),
    ).toBe("pass");
    // CANARY keywords still count in any yaml.
    expect(
      run("staged-canary-deploy", { "rollout.yaml": "kind: Rollout\n" }),
    ).toBe("pass");
  });
  test("large files: ratio threshold", () => {
    const small = Object.fromEntries(
      Array.from({ length: 19 }, (_, i) => [`s${i}.ts`, lines(10)]),
    );
    expect(
      run("large-files-within-limit", { ...small, "big.ts": lines(501) }),
    ).toBe("pass"); // 1/20 = 5%
    expect(
      run("large-files-within-limit", {
        ...small,
        "big.ts": lines(501),
        "big2.ts": lines(600),
      }),
    ).toBe("fail");
    expect(run("large-files-within-limit", { "ok.ts": lines(500) })).toBe(
      "pass",
    );
  });
  test("vendored dirs are ignored", () => {
    expect(run("unit-tests-exist", { "node_modules/x/a.test.ts": "" })).toBe(
      "fail",
    );
  });
  test("rust inline tests count as unit tests", () => {
    expect(
      run("unit-tests-exist", { "src/lib.rs": "#[cfg(test)]\nmod t {}" }),
    ).toBe("pass");
  });
});

describe("determinism and reader isolation", () => {
  test("same fixture gives same result, regardless of listing order", () => {
    const a = runDetectors(reader(tsRepo));
    const b = runDetectors(reader(tsRepo));
    const reversed: ReadinessReader = {
      listFiles: () => Object.keys(tsRepo).reverse(),
      read: (p) => tsRepo[p],
    };
    expect(b).toEqual(a);
    expect(runDetectors(reversed)).toEqual(a);
  });
  test("detectors only observe the repo through the reader", () => {
    const seen: string[] = [];
    const spy: ReadinessReader = {
      listFiles: () => Object.keys(goRepo),
      read: (p) => {
        seen.push(p);
        return goRepo[p];
      },
    };
    runDetectors(spy);
    expect(seen.length).toBeGreaterThan(0);
    for (const p of seen) expect(Object.keys(goRepo)).toContain(p);
    // An empty reader yields only fail/n-a, never pass.
    const empty = runDetectors(reader({}));
    expect(Object.values(empty)).not.toContain("pass");
  });
  test("runDetectors returns a result for every detector", () => {
    expect(Object.keys(runDetectors(reader({}))).sort()).toEqual(
      Object.keys(DETECTORS).sort(),
    );
  });
});

describe("catalogue linkage", () => {
  test("every detector id exists in READINESS_CATALOGUE", () => {
    const ids = new Set(READINESS_CATALOGUE.map((c) => c.id));
    for (const id of Object.keys(DETECTORS)) expect(ids.has(id)).toBe(true);
  });
  test("covers every file-answerable check, including the two security checks", () => {
    expect(Object.keys(DETECTORS)).toHaveLength(28);
  });
});

describe("detector reasons", () => {
  test("runDetectorsWithReasons gives every check a result and a non-empty reason", () => {
    for (const tree of [tsRepo, {}]) {
      const res = runDetectorsWithReasons(reader(tree));
      expect(Object.keys(res).sort()).toEqual(Object.keys(DETECTORS).sort());
      for (const [id, r] of Object.entries(res)) {
        expect(r.reason.trim().length).toBeGreaterThan(0);
        expect(r.result).toBe(runDetectors(reader(tree))[id]);
        expect(r.result).not.toBe("unknown");
      }
    }
  });
  test("reasons are specific to the result", () => {
    const pass = runDetectorsWithReasons(reader(tsRepo))["readme-present"];
    const fail = runDetectorsWithReasons(reader({}))["readme-present"];
    expect(pass?.result).toBe("pass");
    expect(fail?.result).toBe("fail");
    expect(pass?.reason).not.toBe(fail?.reason);
    expect(fail?.reason).toContain("README");
  });
});

describe("docs-links-commands-ci", () => {
  const fixture = (name: string): string =>
    readFileSync(
      new URL(
        `./test-helpers/fixtures/readiness/docs-ci/${name}.workflow.yml`,
        import.meta.url,
      ),
      "utf8",
    );
  const tree = (name: string): Tree => ({
    ".github/workflows/docs.yml": fixture(name),
  });

  test("a workflow running a link checker passes", () => {
    expect(run("docs-links-commands-ci", tree("link-checker"))).toBe("pass");
  });
  test("a workflow running a docs command check passes", () => {
    expect(run("docs-links-commands-ci", tree("docs-command-check"))).toBe(
      "pass",
    );
  });
  test("a workflow with no such step fails with a reason naming what is missing", () => {
    const t = tree("no-docs-check");
    expect(run("docs-links-commands-ci", t)).toBe("fail");
    const r = runDetectorsWithReasons(reader(t))["docs-links-commands-ci"];
    expect(r?.reason).toContain("link checker");
    expect(r?.reason).toContain("docs command check");
  });
  test("a repo with no CI workflows fails", () => {
    expect(run("docs-links-commands-ci", { "README.md": "# x" })).toBe("fail");
  });
  test("a link checker outside a CI file does not count", () => {
    expect(run("docs-links-commands-ci", { "scripts/x.sh": "lychee ." })).toBe(
      "fail",
    );
  });
});

describe("pre-commit hooks meet the standard", () => {
  const LEFTHOOK_FULL =
    "pre-commit:\n  commands:\n    lint:\n      run: eslint {staged_files}\n    secrets:\n      run: gitleaks protect --staged\n";
  const LEFTHOOK_NO_SECRETS =
    "pre-commit:\n  commands:\n    lint:\n      run: eslint {staged_files}\n";
  const reasonFor = (tree: Tree) =>
    runDetectorsWithReasons(reader(tree))["pre-commit-configured"];

  test("lefthook with lint and secret scan passes; without the scan fails naming it", () => {
    expect(
      run("pre-commit-configured", { "lefthook.yml": LEFTHOOK_FULL }),
    ).toBe("pass");
    const out = reasonFor({ "lefthook.yml": LEFTHOOK_NO_SECRETS });
    expect(out.result).toBe("fail");
    expect(out.reason).toContain("secret scan");
    expect(out.reason).not.toContain("lint");
  });
  test("a hook that only runs tests fails, naming lint/format", () => {
    const out = reasonFor({
      "lefthook.yml": "pre-commit:\n  commands:\n    t:\n      run: bun test\n",
    });
    expect(out.result).toBe("fail");
    expect(out.reason).toContain("lint or format");
  });
  test("empty hook file fails and names both gaps", () => {
    const out = reasonFor({ ".husky/pre-commit": "" });
    expect(out.result).toBe("fail");
    expect(out.reason).toContain("lint or format");
    expect(out.reason).toContain("secret scan");
  });
  test("no hook configuration at all fails", () => {
    const out = reasonFor({ "package.json": "{}" });
    expect(out).toEqual({
      result: "fail",
      reason: "no pre-commit hook configuration found",
    });
  });
  test("hooks directory form", () => {
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit": "prettier --check .\ntrufflehog git file://.",
      }),
    ).toBe("pass");
    expect(
      run("pre-commit-configured", {
        ".githooks/pre-commit": "ruff check .\ngitleaks detect",
      }),
    ).toBe("pass");
  });
  test("pre-commit framework form", () => {
    const cfg =
      "repos:\n  - repo: x\n    hooks:\n      - id: black\n      - id: gitleaks\n";
    expect(
      run("pre-commit-configured", { ".pre-commit-config.yaml": cfg }),
    ).toBe("pass");
    expect(
      run("pre-commit-configured", {
        ".pre-commit-config.yaml":
          "repos:\n  - repo: x\n    hooks:\n      - id: black\n",
      }),
    ).toBe("fail");
  });
  test("package-manifest staged-files runner form", () => {
    const pkg = (o: object) => JSON.stringify(o);
    expect(
      run("pre-commit-configured", {
        "package.json": pkg({
          "lint-staged": { "*.ts": ["biome check --write", "secretlint"] },
        }),
      }),
    ).toBe("pass");
    expect(
      run("pre-commit-configured", {
        "package.json": pkg({
          "simple-git-hooks": {
            "pre-commit": "eslint . && gitleaks protect --staged",
          },
        }),
      }),
    ).toBe("pass");
    expect(
      run("pre-commit-configured", {
        "package.json": pkg({ "lint-staged": { "*.ts": "biome check" } }),
      }),
    ).toBe("fail");
  });
  test("husky script delegating to lint-staged uses the manifest config", () => {
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit": "bunx lint-staged\n",
        "package.json": JSON.stringify({
          "lint-staged": {
            "*": ["prettier --write", "gitleaks protect --staged"],
          },
        }),
      }),
    ).toBe("pass");
  });
  test("bare lint/format words in hook ids, flags or paths do not count", () => {
    expect(
      run("pre-commit-configured", {
        ".pre-commit-config.yaml":
          "repos:\n  - repo: x\n    hooks:\n      - id: pretty-format-json\n      - id: gitleaks\n",
      }),
    ).toBe("fail");
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit":
          "gitleaks detect --report-format json\n./scripts/lint.sh\n",
      }),
    ).toBe("fail");
  });
  test("generic lint/format tasks through a runner count", () => {
    for (const cmd of [
      "bun run lint",
      "npm run format",
      "make fmt",
      "cargo fmt --check",
    ])
      expect(
        run("pre-commit-configured", {
          ".husky/pre-commit": `${cmd}\ngitleaks protect --staged`,
        }),
      ).toBe("pass");
  });
  test("only the pre-commit script in a hooks directory counts", () => {
    const out = reasonFor({
      ".husky/pre-commit": "bun test\n",
      ".husky/pre-push": "eslint .\ngitleaks protect --staged\n",
    });
    expect(out.result).toBe("fail");
    expect(out.reason).toContain("lint or format");
    expect(
      reasonFor({ ".githooks/commit-msg": "eslint .\ngitleaks detect" }),
    ).toEqual({
      result: "fail",
      reason: "no pre-commit hook configuration found",
    });
  });
  test("bare lint-staged name, commented-out scanner and package scripts do not count", () => {
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit": "bunx lint-staged\n",
      }),
    ).toBe("fail");
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit": "eslint .\n# gitleaks protect\n",
      }),
    ).toBe("fail");
    expect(
      run("pre-commit-configured", {
        ".husky/pre-commit": "echo hi",
        "package.json": JSON.stringify({
          scripts: { lint: "eslint .", scan: "gitleaks detect" },
        }),
      }),
    ).toBe("fail");
  });
});

// ---------- observability providers (usage evidence for multi-purpose vendors) ----------

const pkgWith = (deps: Record<string, string>): string =>
  JSON.stringify({ name: "x", dependencies: deps });

const OBSERVABILITY: Record<
  string,
  {
    tree: Tree;
    logging: CheckResult;
    errors: CheckResult;
    tracing: CheckResult;
  }
> = {
  "dd-apm-only": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
      "src/a.ts": 'import tracer from "dd-trace";\ntracer.init();\n',
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "dd-python-dogstatsd": {
    tree: {
      "requirements.txt": "flask==3.0\ndatadog==0.49.1\n",
      "app.py": "from datadog import statsd\n",
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "dd-ruby-gem": {
    tree: {
      Gemfile: "source 'https://rubygems.org'\ngem 'rails'\ngem 'datadog'\n",
      "app.rb": "require 'datadog'\n",
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "dd-python-pep621": {
    tree: {
      "pyproject.toml":
        '[project]\nname = "x"\ndependencies = [\n  "flask>=3.0",\n  "datadog>=0.49",\n]\n',
      "app.py": "from datadog import statsd\n",
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "dd-python-pep621-api-client-only": {
    tree: {
      "pyproject.toml":
        '[project]\nname = "x"\ndependencies = [\n  "flask>=3.0",\n  "datadog-api-client>=2.20",\n]\n',
      "app.py": "import datadog_api_client\n",
    },
    logging: "fail",
    errors: "fail",
    tracing: "fail",
  },
  "dd-python-api-client-only": {
    tree: {
      "requirements.txt": "flask==3.0\ndatadog-api-client==2.20\n",
      "app.py": "import datadog_api_client\n",
    },
    logging: "fail",
    errors: "fail",
    tracing: "fail",
  },
  "dd-go-dogstatsd": {
    tree: {
      "go.mod":
        "module example.com/x\n\ngo 1.22\n\nrequire github.com/DataDog/datadog-go/v5 v5.5.0\n",
      "main.go":
        'package main\n\nimport "github.com/DataDog/datadog-go/v5/statsd"\n',
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "dd-browser-rum-only": {
    tree: {
      "package.json":
        '{"name": "x", "dependencies": {"@datadog/browser-rum": "5"}}',
      "src/a.ts":
        'import { datadogRum } from "@datadog/browser-rum";\ndatadogRum.init({});\n',
    },
    logging: "fail",
    errors: "fail",
    tracing: "fail",
  },
  "dd-logs-injection": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
      ".env.example": "DD_LOGS_INJECTION=true\n",
    },
    logging: "pass",
    errors: "fail",
    tracing: "pass",
  },
  "dd-logs-transport": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"datadog-winston": "1"}}',
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
  "dd-agent-logs-enabled": {
    tree: {
      "package.json": '{"name":"x"}',
      "datadog.yaml": "logs_enabled: true\n",
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
  "dd-error-tagging": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
      "src/a.ts": 'span.setTag("error", err);\n',
    },
    logging: "fail",
    errors: "pass",
    tracing: "pass",
  },
  "dd-rum-add-error": {
    tree: {
      "package.json":
        '{"name": "x", "dependencies": {"@datadog/browser-rum": "5"}}',
      "src/a.ts": "datadogRum.addError(e);\n",
    },
    logging: "fail",
    errors: "pass",
    tracing: "fail",
  },
  "posthog-analytics-only": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"posthog-node": "4"}}',
      "src/a.ts": 'posthog.capture({ event: "signup" });\n',
    },
    logging: "fail",
    errors: "fail",
    tracing: "fail",
  },
  "posthog-capture-exception": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"posthog-node": "4"}}',
      "src/a.ts": "posthog.captureException(err);\n",
    },
    logging: "fail",
    errors: "pass",
    tracing: "fail",
  },
  "posthog-exception-autocapture": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"posthog-js": "1"}}',
      "src/a.ts": 'posthog.init("k", { capture_exceptions: true });\n',
    },
    logging: "fail",
    errors: "pass",
    tracing: "fail",
  },
  "grafana-loki-client": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"pino-loki": "2"}}',
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
  "grafana-promtail-config": {
    tree: {
      "package.json": '{"name":"x"}',
      "promtail-config.yaml": "clients: []\n",
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
  "grafana-otel-logs-exporter": {
    tree: {
      "package.json":
        '{"name": "x", "dependencies": {"@opentelemetry/sdk-logs": "1"}}',
    },
    logging: "pass",
    errors: "fail",
    tracing: "pass",
  },
  "grafana-alloy-loki-write": {
    tree: {
      "package.json": '{"name":"x"}',
      "config.alloy": 'loki.write "default" {}\n',
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
  "grafana-alloy-metrics": {
    tree: {
      "package.json": '{"name":"x"}',
      "config.alloy": 'prometheus.remote_write "m" {}\n',
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "grafana-tempo-config": {
    tree: { "package.json": '{"name":"x"}', "tempo.yaml": "server: {}\n" },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "grafana-mimir-config": {
    tree: { "package.json": '{"name":"x"}', "mimir.yaml": "server: {}\n" },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "grafana-pyroscope-dependency": {
    tree: {
      "package.json":
        '{"name": "x", "dependencies": {"@pyroscope/nodejs": "0"}}',
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "newrelic-apm-only": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"newrelic": "11"}}',
    },
    logging: "fail",
    errors: "fail",
    tracing: "pass",
  },
  "newrelic-notice-error": {
    tree: {
      "package.json": '{"name": "x", "dependencies": {"newrelic": "11"}}',
      "src/a.ts": "newrelic.noticeError(err);\n",
    },
    logging: "fail",
    errors: "pass",
    tracing: "pass",
  },
  "newrelic-logs-enricher": {
    tree: {
      "package.json":
        '{"name": "x", "dependencies": {"@newrelic/winston-enricher": "4"}}',
    },
    logging: "pass",
    errors: "fail",
    tracing: "fail",
  },
};

describe("observability providers per category", () => {
  for (const [name, c] of Object.entries(OBSERVABILITY)) {
    test(name, () => {
      expect(run("structured-logging", c.tree)).toBe(c.logging);
      expect(run("error-tracking-configured", c.tree)).toBe(c.errors);
      expect(run("tracing-metrics-instrumented", c.tree)).toBe(c.tracing);
    });
  }

  test("PostHog never counts for logging, tracing or metrics, even with exception capture", () => {
    for (const name of [
      "posthog-capture-exception",
      "posthog-exception-autocapture",
    ]) {
      const tree = OBSERVABILITY[name]?.tree ?? {};
      expect(run("structured-logging", tree)).toBe("fail");
      expect(run("tracing-metrics-instrumented", tree)).toBe("fail");
    }
  });

  test("a usage marker in a test file does not count", () => {
    expect(
      run("error-tracking-configured", {
        "package.json": pkgWith({ "posthog-node": "4" }),
        "src/a.test.ts": "posthog.captureException(err);\n",
      }),
    ).toBe("fail");
  });

  test("vendor error markers without the vendor dependency do not count", () => {
    expect(
      run("error-tracking-configured", {
        "package.json": pkgWith({ express: "4" }),
        "src/a.ts":
          'captureException(err);\nspan.setTag("error", e);\nnoticeError(e);\n',
      }),
    ).toBe("fail");
  });

  test("single-purpose error trackers count from the dependency alone", () => {
    for (const dep of ["@sentry/node", "rollbar", "@bugsnag/js"]) {
      expect(
        run("error-tracking-configured", {
          "package.json": pkgWith({ [dep]: "1" }),
        }),
      ).toBe("pass");
    }
  });

  test("OTEL_LOGS_EXPORTER in an env example counts unless it is none", () => {
    expect(
      run("structured-logging", {
        "package.json": '{"name":"x"}',
        ".env.example": "OTEL_LOGS_EXPORTER=otlp\n",
      }),
    ).toBe("pass");
    expect(
      run("structured-logging", {
        "package.json": '{"name":"x"}',
        ".env.example": "OTEL_LOGS_EXPORTER=none\n",
      }),
    ).toBe("fail");
  });

  test("Datadog set_exc_info and DD_ERROR_TRACKING count with a Datadog dependency", () => {
    expect(
      run("error-tracking-configured", {
        "requirements.txt": "ddtrace==2.0\n",
        "app.py": "span.set_exc_info(*sys.exc_info())\n",
      }),
    ).toBe("pass");
    expect(
      run("error-tracking-configured", {
        "package.json": pkgWith({ "dd-trace": "5" }),
        ".env.example": "DD_ERROR_TRACKING_ENABLED=true\n",
      }),
    ).toBe("pass");
    expect(
      run("error-tracking-configured", {
        "package.json": pkgWith({ "dd-trace": "5" }),
      }),
    ).toBe("fail");
  });

  test("no toolchain stays n/a", () => {
    expect(
      run("structured-logging", { "datadog.yaml": "logs_enabled: true\n" }),
    ).toBe("n/a");
  });
});

describe("patterns-declared", () => {
  const own = (id: string, kind = "enforce") =>
    `id: ${id}\nkind: ${kind}\ndescription: d\ndetector: {type: forbidden-path}\npaths: ["x/**"]\n`;
  const at = (name: string) => `.shipwright/patterns/${name}.yml`;
  const reasonOf = (tree: Tree) =>
    runDetectorsWithReasons(reader(tree))["patterns-declared"]?.reason;

  test("a repo with no patterns fails: shipped defaults alone do not count", () => {
    const tree: Tree = { "src/routes/a.ts": "", ".shipwright/a.yml": "" };
    expect(run("patterns-declared", tree)).toBe("fail");
    expect(reasonOf(tree)).toContain("no enforce pattern declared");
  });

  test("passes on a repo's own pattern or an extended default", () => {
    expect(run("patterns-declared", { [at("a")]: own("a") })).toBe("pass");
    expect(
      run("patterns-declared", {
        [at("a")]: "id: a\nextends: shipwright/layering\n",
      }),
    ).toBe("pass");
  });

  test("disables and exemplars enforce nothing", () => {
    expect(
      run("patterns-declared", {
        [at("off")]: "id: shipwright/layering\ndisabled: no transport layer\n",
        [at("copy")]: own("copy", "exemplar"),
      }),
    ).toBe("fail");
  });

  test("files outside the patterns directory are not patterns", () => {
    expect(
      run("patterns-declared", {
        ".shipwright/patterns/baselines/a.yml": own("a"),
        "docs/a.yml": own("a"),
        ".shipwright/patterns/a.md": own("a"),
      }),
    ).toBe("fail");
  });

  test("patterns that do not load fail with their own reason", () => {
    const tree: Tree = { [at("a")]: own("a"), [at("b")]: "id: b\n" };
    expect(run("patterns-declared", tree)).toBe("fail");
    expect(reasonOf(tree)).toContain("do not load");
    expect(patternAdoption(reader(tree))).toBeUndefined();
  });
});

describe("pattern default adoption", () => {
  test("counts applicable defaults on, extended and disabled", () => {
    // layering, authz-in-service, role-comparisons, privileged-role-names and
    // the four security defaults apply to routes/; config-format to
    // .shipwright/. Candidate defaults run too, so they count as on.
    const tree: Tree = {
      "src/routes/a.ts": "",
      ".shipwright/patterns/a.yml": "id: a\nextends: shipwright/layering\n",
    };
    expect(patternAdoption(reader(tree))).toEqual({
      on: 8,
      extended: 1,
      disabled: 0,
    });
    expect(
      patternAdoption(
        reader({
          ...tree,
          ".shipwright/patterns/b.yml":
            "id: shipwright/authz-in-service\ndisabled: handled by the gateway\n",
        }),
      ),
    ).toEqual({ on: 7, extended: 1, disabled: 1 });
  });

  test("a default that is disabled and also extended counts once, as extended", () => {
    expect(
      patternAdoption(
        reader({
          ".shipwright/patterns/a.yml": "id: a\nextends: shipwright/layering\n",
          ".shipwright/patterns/b.yml":
            "id: shipwright/layering\ndisabled: replaced\n",
        }),
      ),
    ).toEqual({ on: 1, extended: 1, disabled: 0 });
  });

  test("an empty repo has no default on", () => {
    expect(patternAdoption(reader({}))).toEqual({
      on: 0,
      extended: 0,
      disabled: 0,
    });
  });
});

describe("pattern-gate-in-ci", () => {
  const ci = (cmd: string): Tree => ({
    ".github/workflows/ci.yml": `jobs:\n  a:\n    steps:\n      - run: ${cmd}\n`,
  });

  test("passes when a CI workflow runs pattern-check, else fails", () => {
    expect(run("pattern-gate-in-ci", ci("bun x/pattern-check.ts"))).toBe(
      "pass",
    );
    expect(run("pattern-gate-in-ci", ci("bun test"))).toBe("fail");
    expect(run("pattern-gate-in-ci", {})).toBe("fail");
  });

  test("this repo's own CI step passes", () => {
    const real = (p: string) =>
      readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    const paths = [".github/workflows/ci.yml", "scripts/pattern-check-ci.ts"];
    expect(
      run(
        "pattern-gate-in-ci",
        Object.fromEntries(paths.map((p) => [p, real(p)])),
      ),
    ).toBe("pass");
  });
});

describe("pattern checks in the catalogue", () => {
  test("both are level 4, owned by entropy-patrol", () => {
    for (const id of ["patterns-declared", "pattern-gate-in-ci"]) {
      expect(READINESS_CATALOGUE.find((c) => c.id === id)).toMatchObject({
        level: 4,
        owner: "entropy-patrol",
      });
    }
  });
});

// ---------- Sentry metrics ----------

const metricsCheck = (tree: Tree) => run("tracing-metrics-instrumented", tree);

const SEND = 'Sentry.metrics.count("widgets_built", 1);\n';

/** A Node repo declaring one dependency and holding one source file. */
const sentryNode = (
  dep: string,
  source = SEND,
  path = "src/a.ts",
): Tree => ({
  "package.json": pkgWith({ [dep]: "11" }),
  [path]: source,
});

describe("Sentry metrics count as metrics instrumentation", () => {
  const passes: Record<string, Tree> = {
    "count on Sentry.metrics": sentryNode("@sentry/node"),
    "gauge on an injected metrics slice": sentryNode(
      "@sentry/bun",
      'const metrics = client?.metrics;\nmetrics.gauge("queue_depth", n);\n',
    ),
    "distribution through optional chaining": sentryNode(
      "@sentry/bun",
      'deps.sentryClient?.metrics?.distribution?.("http_request_ms", ms, {\n  unit: "millisecond",\n});\n',
    ),
    "a wrapper passing the metric name": sentryNode(
      "@sentry/node",
      "export const bump = (name: string) => Sentry.metrics.count(name, 1);\n",
    ),
    python: {
      "requirements.txt": "sentry-sdk[flask]>=2.44\n",
      "app.py": 'sentry_sdk.metrics.count(\n    "widgets_built", 1\n)\n',
    },
    "python pyproject": {
      "pyproject.toml": '[project]\ndependencies = ["sentry-sdk>=2.44"]\n',
      "app.py": 'sentry_sdk.metrics.gauge("queue_depth", 3)\n',
    },
    ruby: {
      Gemfile: 'gem "sentry-ruby"\n',
      "app.rb": 'Sentry.metrics.distribution("latency_ms", 12)\n',
    },
    go: {
      "go.mod": "module x\n\nrequire github.com/getsentry/sentry-go v0.42.0\n",
      "main.go": 'meter := sentry.NewMeter(ctx)\nmeter.Count("requests", 1)\n',
    },
    "go chained meter": {
      "go.mod": "module x\n\nrequire github.com/getsentry/sentry-go v0.42.0\n",
      "main.go": 'sentry.NewMeter(ctx).Gauge("queue_depth", 7)\n',
    },
    "java gradle": {
      "build.gradle": 'implementation "io.sentry:sentry:8.30.0"\n',
      "src/main/java/A.java": 'Sentry.metrics().count("button_click", 1.0);\n',
    },
    "java maven": {
      "pom.xml":
        "<dependency>\n  <groupId>io.sentry</groupId>\n  <artifactId>sentry-spring-boot-starter-jakarta</artifactId>\n</dependency>\n",
      "src/main/java/A.java":
        'Sentry.metrics().gauge("queue_depth", 42.0);\n',
    },
    rust: {
      "Cargo.toml": '[dependencies]\nsentry = "0.48"\n',
      "src/main.rs": 'metrics::counter("http.requests", 1).capture();\n',
    },
    "rust dependency table": {
      "Cargo.toml": '[dependencies.sentry]\nversion = "0.48"\n',
      "src/main.rs":
        'sentry::metrics::distribution("response_ms", 1.5).capture();\n',
    },
  };
  for (const [name, tree] of Object.entries(passes)) {
    test(`passes: ${name}`, () => {
      expect(metricsCheck(tree)).toBe("pass");
    });
  }

  test("passes for each server SDK package", () => {
    for (const pkg of [
      "node",
      "node-core",
      "bun",
      "deno",
      "nestjs",
      "nextjs",
      "serverless",
      "aws-serverless",
      "google-cloud-serverless",
      "cloudflare",
      "vercel-edge",
      "remix",
      "sveltekit",
      "nuxt",
      "astro",
      "solidstart",
      "react-router",
      "tanstackstart-react",
      "hono",
      "elysia",
    ]) {
      expect([pkg, metricsCheck(sentryNode(`@sentry/${pkg}`))]).toEqual([
        pkg,
        "pass",
      ]);
    }
  });

  test("fails: a Sentry SDK with no metric call", () => {
    expect(
      metricsCheck(
        sentryNode("@sentry/node", "Sentry.captureException(err);\n"),
      ),
    ).toBe("fail");
  });

  test("fails: a metric-like call with no Sentry SDK", () => {
    expect(metricsCheck(sentryNode("express"))).toBe("fail");
  });

  test("fails: a call that is not a Sentry metric", () => {
    for (const source of [
      "const n = metrics.count();\n",
      'items.count("a");\n',
      'metrics.record("a", 1);\n',
    ]) {
      expect(metricsCheck(sentryNode("@sentry/node", source))).toBe("fail");
    }
  });

  test("fails: the metric call appears only in tests, Markdown or config", () => {
    for (const path of [
      "src/a.test.ts",
      "tests/a.ts",
      "README.md",
      "docs/metrics.md",
      "config/metrics.yml",
    ]) {
      expect([
        path,
        metricsCheck(sentryNode("@sentry/node", SEND, path)),
      ]).toEqual([path, "fail"]);
    }
  });

  test("fails: browser-only, mobile-only and look-alike packages", () => {
    for (const dep of [
      "@sentry/browser",
      "@sentry/react",
      "@sentry/vue",
      "@sentry/angular",
      "@sentry/svelte",
      "@sentry/react-native",
      "@sentry/node-native",
      "@sentry/nextjs-plugin",
      "@sentry/cli",
      "sentry",
    ]) {
      expect([dep, metricsCheck(sentryNode(dep))]).toEqual([dep, "fail"]);
    }
  });

  test("fails: Android-only Java artifacts and look-alike manifest entries", () => {
    const java = 'Sentry.metrics().count("button_click", 1.0);\n';
    expect(
      metricsCheck({
        "build.gradle": 'implementation "io.sentry:sentry-android:8.30.0"\n',
        "src/main/java/A.java": java,
      }),
    ).toBe("fail");
    expect(
      metricsCheck({
        "Cargo.toml": '[dependencies]\nsentry-types = "0.48"\n',
        "src/main.rs": 'metrics::counter("http.requests", 1).capture();\n',
      }),
    ).toBe("fail");
    expect(
      metricsCheck({
        "requirements.txt": "sentry-sdk-stubs==1\n",
        "app.py": 'sentry_sdk.metrics.count("widgets_built", 1)\n',
      }),
    ).toBe("fail");
  });

  test("n/a: no recognised toolchain", () => {
    expect(metricsCheck({ "a.ts": SEND })).toBe("n/a");
  });
});
