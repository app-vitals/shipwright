import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dirReader } from "./agent-readiness-scorer.ts";
import { scanBaseline } from "./entropy-baseline.ts";
import { dirIO, scanRepo } from "./environments-scan.ts";
import { check as patternCheck } from "./pattern-check.ts";
import { PatternError, PLUGIN_DEFAULTS_DIR } from "./patterns.ts";
import {
  type CronRun,
  type DetectorDeps,
  detectNoStaleDuplicationPattern,
  detectPatrolCoverage,
  type PatrolFinding,
} from "./readiness-api-detectors.ts";
import { runDetectors } from "./readiness-detectors.ts";
import { detectSastInCi } from "./sast-detect.ts";
import { assessContract, RULE_MISSING } from "./security-contract-gaps.ts";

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

// Keeps the unrelated lockfile / tool-version patrol assertions satisfied.
const PINNED = {
  "package.json": PKG,
  "bun.lock": "",
  ".tool-versions": "bun 1.3",
};
const SARIF_UPLOAD =
  "      - uses: actions/upload-artifact@v4\n        with:\n          name: sast-report\n          path: results.sarif\n";
const SAST_PREFIX = "jobs:\n  a:\n    steps:\n";

const patternFile = (id: string, extra = "kind: enforce") =>
  `id: ${id}\n${extra}\ndescription: d\ndetector: {type: forbidden-path}\npaths: ["tmp/**"]\n`;
const gate = (cmd: string) => `jobs:\n  a:\n    steps:\n      - run: ${cmd}\n`;

const FIXTURES: Record<string, Record<string, string>> = {
  "patterns-own-rule-gated": {
    ...PINNED,
    ".shipwright/patterns/no-tmp.yml": patternFile("no-tmp"),
    ".github/workflows/ci.yml": gate("bun run gate"),
    "package.json": JSON.stringify({
      name: "x",
      scripts: { gate: "bun scripts/pattern-check.ts --repo ." },
    }),
  },
  "patterns-extended-default-ungated": {
    ...PINNED,
    ".shipwright/patterns/routes.yml":
      "id: routes\nextends: shipwright/layering\n",
    ".github/workflows/ci.yml": gate("bun test"),
  },
  "patterns-only-a-disable": {
    ...PINNED,
    "src/routes/a.ts": "",
    ".shipwright/patterns/off.yml":
      "id: shipwright/layering\ndisabled: no data layer\n",
  },
  "patterns-only-an-exemplar": {
    ...PINNED,
    ".shipwright/patterns/copy.yml": patternFile("copy", "kind: exemplar"),
  },
  "patterns-invalid": {
    ...PINNED,
    ".shipwright/patterns/bad.yml": "id: bad\n",
  },

  "contract-valid": { ...PINNED, ".shipwright/security.yml": "version: 1\n" },
  "contract-invalid": {
    ...PINNED,
    ".shipwright/security.yml": "notes: no version\n",
  },
  "contract-absent-prose-only": { ...PINNED, "SECURITY.md": "# policy\n" },
  "sast-tool-and-named-sarif": {
    ...PINNED,
    ".github/workflows/sast.yml": `${SAST_PREFIX}      - run: semgrep --sarif -o results.sarif\n${SARIF_UPLOAD}`,
  },
  "sast-tool-without-sarif-artifact": {
    ...PINNED,
    ".github/workflows/sast.yml": `${SAST_PREFIX}      - run: semgrep ci\n`,
  },
  "sast-tool-in-one-file-sarif-in-another": {
    ...PINNED,
    ".github/workflows/sast.yml": `${SAST_PREFIX}      - run: semgrep ci\n`,
    ".github/workflows/scan.yml": `${SAST_PREFIX}      - run: grype img\n${SARIF_UPLOAD}`,
  },
  "sast-none": { ...PINNED },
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
  // Observability providers: positive per provider, negative per multi-purpose vendor.
  "obs-dd-apm-only": {
    "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
    "src/a.ts": 'import tracer from "dd-trace";\ntracer.init();\n',
  },
  "obs-dd-browser-rum-only": {
    "package.json":
      '{"name": "x", "dependencies": {"@datadog/browser-rum": "5"}}',
    "src/a.ts":
      'import { datadogRum } from "@datadog/browser-rum";\ndatadogRum.init({});\n',
  },
  "obs-dd-logs-injection": {
    "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
    ".env.example": "DD_LOGS_INJECTION=true\n",
  },
  "obs-dd-logs-transport": {
    "package.json": '{"name": "x", "dependencies": {"datadog-winston": "1"}}',
  },
  "obs-dd-agent-logs-enabled": {
    "package.json": '{"name":"x"}',
    "datadog.yaml": "logs_enabled: true\n",
  },
  "obs-dd-error-tagging": {
    "package.json": '{"name": "x", "dependencies": {"dd-trace": "5"}}',
    "src/a.ts": 'span.setTag("error", err);\n',
  },
  "obs-dd-rum-add-error": {
    "package.json":
      '{"name": "x", "dependencies": {"@datadog/browser-rum": "5"}}',
    "src/a.ts": "datadogRum.addError(e);\n",
  },
  "obs-posthog-analytics-only": {
    "package.json": '{"name": "x", "dependencies": {"posthog-node": "4"}}',
    "src/a.ts": 'posthog.capture({ event: "signup" });\n',
  },
  "obs-posthog-capture-exception": {
    "package.json": '{"name": "x", "dependencies": {"posthog-node": "4"}}',
    "src/a.ts": "posthog.captureException(err);\n",
  },
  "obs-posthog-exception-autocapture": {
    "package.json": '{"name": "x", "dependencies": {"posthog-js": "1"}}',
    "src/a.ts": 'posthog.init("k", { capture_exceptions: true });\n',
  },
  "obs-grafana-loki-client": {
    "package.json": '{"name": "x", "dependencies": {"pino-loki": "2"}}',
  },
  "obs-grafana-promtail-config": {
    "package.json": '{"name":"x"}',
    "promtail-config.yaml": "clients: []\n",
  },
  "obs-grafana-otel-logs-exporter": {
    "package.json":
      '{"name": "x", "dependencies": {"@opentelemetry/sdk-logs": "1"}}',
  },
  "obs-grafana-alloy-loki-write": {
    "package.json": '{"name":"x"}',
    "config.alloy": 'loki.write "default" {}\n',
  },
  "obs-grafana-alloy-metrics": {
    "package.json": '{"name":"x"}',
    "config.alloy": 'prometheus.remote_write "m" {}\n',
  },
  "obs-grafana-tempo-config": {
    "package.json": '{"name":"x"}',
    "tempo.yaml": "server: {}\n",
  },
  "obs-grafana-mimir-config": {
    "package.json": '{"name":"x"}',
    "mimir.yaml": "server: {}\n",
  },
  "obs-grafana-pyroscope-dependency": {
    "package.json": '{"name": "x", "dependencies": {"@pyroscope/nodejs": "0"}}',
  },
  "obs-newrelic-apm-only": {
    "package.json": '{"name": "x", "dependencies": {"newrelic": "11"}}',
  },
  "obs-newrelic-notice-error": {
    "package.json": '{"name": "x", "dependencies": {"newrelic": "11"}}',
    "src/a.ts": "newrelic.noticeError(err);\n",
  },
  "obs-newrelic-logs-enricher": {
    "package.json":
      '{"name": "x", "dependencies": {"@newrelic/winston-enricher": "4"}}',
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
  "patterns-own-rule-gated": {
    "patterns-declared": "pass",
    "pattern-gate-in-ci": "pass",
  },
  "patterns-extended-default-ungated": {
    "patterns-declared": "pass",
    "pattern-gate-in-ci": "fail",
  },
  "patterns-only-a-disable": { "patterns-declared": "fail" },
  "patterns-only-an-exemplar": { "patterns-declared": "fail" },
  "patterns-invalid": { "patterns-declared": "fail" },
  "sast-none": {
    "sast-scan-ci": "fail",
    "patterns-declared": "fail",
    "pattern-gate-in-ci": "fail",
  },
  "contract-valid": { "security-contract-present": "pass" },
  "contract-invalid": { "security-contract-present": "fail" },
  "contract-absent-prose-only": { "security-contract-present": "fail" },
  "sast-tool-and-named-sarif": { "sast-scan-ci": "pass" },
  "sast-tool-without-sarif-artifact": { "sast-scan-ci": "fail" },
  "sast-tool-in-one-file-sarif-in-another": { "sast-scan-ci": "fail" },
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
  "obs-dd-apm-only": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-dd-browser-rum-only": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-dd-logs-injection": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-dd-logs-transport": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-dd-agent-logs-enabled": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-dd-error-tagging": {
    "structured-logging": "fail",
    "error-tracking-configured": "pass",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-dd-rum-add-error": {
    "structured-logging": "fail",
    "error-tracking-configured": "pass",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-posthog-analytics-only": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-posthog-capture-exception": {
    "structured-logging": "fail",
    "error-tracking-configured": "pass",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-posthog-exception-autocapture": {
    "structured-logging": "fail",
    "error-tracking-configured": "pass",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-grafana-loki-client": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-grafana-promtail-config": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-grafana-otel-logs-exporter": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-grafana-alloy-loki-write": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "obs-grafana-alloy-metrics": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-grafana-tempo-config": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-grafana-mimir-config": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-grafana-pyroscope-dependency": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-newrelic-apm-only": {
    "structured-logging": "fail",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-newrelic-notice-error": {
    "structured-logging": "fail",
    "error-tracking-configured": "pass",
    "tracing-metrics-instrumented": "pass",
  },
  "obs-newrelic-logs-enricher": {
    "structured-logging": "pass",
    "error-tracking-configured": "fail",
    "tracing-metrics-instrumented": "fail",
  },
  "no-toolchain": {
    "structured-logging": "n/a",
    "error-tracking-configured": "n/a",
    "tracing-metrics-instrumented": "n/a",
  },
};

/**
 * Whether the entropy patrol's pattern run (pattern-check with the plugin
 * defaults) finds an enforce pattern the repo declared itself. A load error
 * (exit 2) finds none.
 */
function patrolSeesRepoPattern(repo: string): boolean {
  try {
    const { out } = patternCheck({
      repo,
      defaults: PLUGIN_DEFAULTS_DIR,
      metrics: false,
      update: false,
      init: false,
    });
    const { patterns, notApplicable } = out as {
      patterns: { id: string }[];
      notApplicable: string[];
    };
    return [...patterns.map((p) => p.id), ...notApplicable].some(
      (id) => !id.startsWith("shipwright/"),
    );
  } catch (e) {
    if (e instanceof PatternError) return false;
    throw e;
  }
}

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
      // The security patrol's contract and SAST posture rules are the same
      // predicates the two readiness checks use.
      expect(
        assessContract(dir).findings.some((f) => f.rule === RULE_MISSING),
      ).toBe(scored["security-contract-present"] === "fail");
      const workflows = dirReader(dir)
        .listFiles()
        .filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))
        .map((f) => dirReader(dir).read(f) ?? "");
      expect(detectSastInCi(workflows)).toBe(scored["sast-scan-ci"] === "pass");
      // patterns-declared reads patterns with the patrol's own loader.
      expect(patrolSeesRepoPattern(dir)).toBe(
        scored["patterns-declared"] === "pass",
      );
      // Entropy flags CI only when lint or type check is absent; the scorer's
      // combined check fails in exactly those cases.
      expect(entropy.includes("tooling_ci_lint_typecheck")).toBe(
        scored["ci-runs-lint-typecheck"] === "fail",
      );
    });
  }
});

// ─── The two duplication checks ──────────────────────────────────────────────

const NOW = "2026-11-28T00:00:00.000Z";
const RECENT = "2026-11-24T05:00:00.000Z";
const OLD = "2026-05-01T05:00:00.000Z";

/** A run record shaped like the one duplication-scan writes. */
const scanRun = (
  total: number | undefined,
  coverage: Record<string, string> | undefined,
): CronRun => ({
  cronId: "duplication-patrol",
  repo: "acme/widgets",
  startedAt: RECENT,
  finishedAt: RECENT,
  outcome: "no_op",
  metrics: total === undefined ? {} : { partitions_total: total },
  machineState: coverage ? { partition_coverage: coverage } : {},
});

const readyPattern = (since: string): PatrolFinding => ({
  cronId: "duplication-patrol",
  repo: "acme/widgets",
  fingerprint: since,
  status: "ready_to_propose",
  firstSeen: since,
  lastSeen: RECENT,
  detail: null,
  history: [{ at: since, status: "ready_to_propose" }],
});

const DUPLICATION_RUNS: Array<[string, CronRun | null, "pass" | "fail"]> = [
  ["no run", null, "fail"],
  ["run without partition data", scanRun(undefined, undefined), "fail"],
  ["partition count without coverage map", scanRun(1, undefined), "fail"],
  ["empty coverage map", scanRun(1, {}), "fail"],
  ["a partition never covered", scanRun(2, { api: RECENT }), "fail"],
  ["a partition covered too long ago", scanRun(1, { ".": OLD }), "fail"],
  ["an unparseable coverage date", scanRun(1, { ".": "soon" }), "fail"],
  ["single partition covered", scanRun(1, { ".": RECENT }), "pass"],
  ["every partition covered", scanRun(2, { api: RECENT, web: RECENT }), "pass"],
];

const READY_SETS: Array<[string, PatrolFinding[], boolean]> = [
  ["no ready pattern", [], false],
  ["a fresh ready pattern", [readyPattern(RECENT)], false],
  ["a stale ready pattern", [readyPattern(OLD)], true],
];

describe("the duplication checks agree on coverage", () => {
  for (const [runName, run, coverage] of DUPLICATION_RUNS) {
    for (const [readyName, ready, isStale] of READY_SETS) {
      it(`${runName}, ${readyName}`, async () => {
        const deps = {
          clock: { now: () => new Date(NOW) },
          taskStore: {
            latestRun: async () => run,
            listFindings: async () => ready,
          },
        } as unknown as DetectorDeps;
        const covered = await detectPatrolCoverage("acme/widgets", deps);
        const stale = await detectNoStaleDuplicationPattern(
          "acme/widgets",
          deps,
        );
        expect(covered.result).toBe(coverage);
        expect(stale.result).toBe(
          coverage === "pass" && !isStale ? "pass" : "fail",
        );
        if (coverage === "fail") expect(stale.reason).toBe(covered.reason);
      });
    }
  }
});
