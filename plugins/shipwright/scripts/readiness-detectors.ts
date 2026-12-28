/**
 * plugins/shipwright/scripts/readiness-detectors.ts
 *
 * File-based readiness detectors: one pure function per RDY-1.1 catalogue
 * check that can be answered from a repo checkout alone. Each returns
 * `pass | fail | n/a` (`n/a` = the check does not apply to the detected
 * toolchain(s), e.g. a type checker for Go, or any language-specific check in a
 * repo with no recognised toolchain — never an assumption of TypeScript).
 *
 * Toolchain detection mirrors references/toolchain-patterns.md: package.json,
 * Cargo.toml, go.mod, Maven/Gradle, Python, Ruby, Makefile.
 *
 * Detectors read the repo ONLY through the injected `ReadinessReader`, so they
 * are testable with fixture trees. The one other input is the default pattern
 * files shipped with this plugin, read by the pattern loader. Deterministic: no
 * clock, no LLM, and results do not depend on the order the reader lists files
 * in.
 *
 * Exports:
 *   ReadinessReader, Detector, DETECTORS, runDetectors, detectToolchains,
 *   patternAdoption, plus one `detect*` function per check.
 *
 * Not covered (need GitHub API / task store, not a checkout): default-branch-protected,
 * docs-fresh, no-critical-security-findings, no-high-entropy-findings,
 * test-suite-speed-budget, no-stale-duplication-pattern,
 * pattern-baselines-shrinking, patrol-coverage, and every catalogue check
 * whose detector has not shipped yet (the scorer reports those as `n/a`).
 */
import { ciRunsPatternCheck } from "./pattern-gate-detect.ts";
import {
  applicable,
  DEFAULT_NAMESPACE,
  loadPatterns,
  PATTERNS_DIR,
  PatternError,
  type PatternSet,
  PLUGIN_DEFAULTS_DIR,
} from "./patterns.ts";
import {
  type CheckResult,
  LARGE_FILE_LINES,
  LARGE_FILE_MAX_PERCENT,
} from "./readiness-catalogue.ts";
import { detectSastInCi } from "./sast-detect.ts";
import { loadSecurityContractWith } from "./security-contract.ts";

/** Read-only view of a repo checkout. Paths are repo-relative, POSIX-style. */
export interface ReadinessReader {
  /** Every file path in the checkout (any order). */
  listFiles(): readonly string[];
  /** File contents, or undefined when absent/unreadable. */
  read(path: string): string | undefined;
}

export type Detector = (reader: ReadinessReader) => CheckResult;

export type Toolchain = "node" | "rust" | "go" | "java" | "python" | "ruby" | "make";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
]);

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|go|rs|java|kt|py|rb|scala|cs|php|swift|c|cc|cpp|h)$/;
const GENERATED = /(\.d\.ts|\.min\.js|\.pb\.go|_pb2\.py|\.generated\.\w+)$|(^|\/)generated\//;

// ---------- helpers ----------

/** Secret-scanner names, shared by the CI secret-scanning and pre-commit detectors. */
const SECRET_SCANNER =
  /\b(gitleaks|trufflehog|detect-secrets|git-secrets|ggshield|secret[-_ ]?scan(ning)?|secretlint)\b/i;

/** Sorted, de-duplicated, normalised file list with vendored/build dirs removed. */
function files(r: ReadinessReader): string[] {
  const out = new Set<string>();
  for (const raw of r.listFiles()) {
    const p = raw.replace(/^\.\//, "");
    if (p.split("/").some((seg) => IGNORED_DIRS.has(seg))) continue;
    out.add(p);
  }
  return [...out].sort();
}

const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

const hasBase = (fs: readonly string[], re: RegExp): boolean => fs.some((f) => re.test(base(f)));

const hasPath = (fs: readonly string[], re: RegExp): boolean => fs.some((f) => re.test(f));

function text(r: ReadinessReader, paths: readonly string[]): string {
  return paths.map((p) => r.read(p) ?? "").join("\n");
}

const rootDoc = (fs: readonly string[], re: RegExp): string[] =>
  fs.filter((f) => !f.includes("/") && re.test(f));

export function detectToolchains(r: ReadinessReader): Toolchain[] {
  const fs = files(r);
  const found: Toolchain[] = [];
  const add = (t: Toolchain, re: RegExp) => {
    if (hasBase(fs, re)) found.push(t);
  };
  add("node", /^package\.json$/);
  add("rust", /^Cargo\.toml$/);
  add("go", /^go\.mod$/);
  add("java", /^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/);
  add("python", /^(pyproject\.toml|requirements[\w.-]*\.txt|setup\.py|setup\.cfg|Pipfile)$/);
  add("ruby", /^(Gemfile|[\w.-]+\.gemspec)$/);
  add("make", /^Makefile$/);
  return found;
}

/** Combine per-toolchain results: any pass wins, else any fail, else n/a. */
function combine(results: readonly CheckResult[]): CheckResult {
  if (results.includes("pass")) return "pass";
  if (results.includes("fail")) return "fail";
  return "n/a";
}

type PerToolchain = Partial<Record<Toolchain, (r: ReadinessReader, fs: string[]) => CheckResult>>;

/** Run per-toolchain handlers; toolchains with no handler contribute n/a. */
function perToolchain(r: ReadinessReader, handlers: PerToolchain): CheckResult {
  const fs = files(r);
  return combine(detectToolchains(r).map((t) => handlers[t]?.(r, fs) ?? "n/a"));
}

const yn = (b: boolean): CheckResult => (b ? "pass" : "fail");

const pyproject = (r: ReadinessReader, fs: string[]): string =>
  text(
    r,
    fs.filter((f) => base(f) === "pyproject.toml"),
  );

const pkgJson = (r: ReadinessReader, fs: string[]): string =>
  text(
    r,
    fs.filter((f) => base(f) === "package.json"),
  );

const buildFiles = (r: ReadinessReader, fs: string[]): string =>
  text(
    r,
    fs.filter((f) => /^(pom\.xml|build\.gradle(\.kts)?)$/.test(base(f))),
  );

const CI_FILE =
  /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|\.circleci\/config\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|Jenkinsfile)$/;

function ciFiles(fs: readonly string[]): string[] {
  return fs.filter((f) => CI_FILE.test(f));
}

const ciText = (r: ReadinessReader): string => text(r, ciFiles(files(r)));

const isSource = (f: string): boolean => SOURCE_EXT.test(f) && !GENERATED.test(f);

function isTestFile(r: ReadinessReader, f: string): boolean {
  if (!isSource(f)) return false;
  if (
    /(\.|_)(test|spec)\.[a-z]+$/.test(f) ||
    /(^|\/)test_[^/]+\.py$/.test(f) ||
    /_test\.(go|py)$/.test(f) ||
    /_spec\.rb$/.test(f) ||
    /(^|\/)(tests?|__tests__|spec)\//.test(f) ||
    /(^|\/)src\/test\//.test(f) ||
    /Tests?\.(java|kt|cs)$/.test(f)
  ) {
    return true;
  }
  // Rust unit tests live inline in source files.
  return f.endsWith(".rs") && /#\[(cfg\(test\)|test)\]/.test(r.read(f) ?? "");
}

// ---------- Level 1 ----------

export const detectReadmePresent: Detector = (r) =>
  yn(rootDoc(files(r), /^readme(\.[a-z]+)?$/i).length > 0);

export const detectLinterConfigured: Detector = (r) =>
  perToolchain(r, {
    node: (rd, fs) =>
      yn(
        hasBase(
          fs,
          /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.[a-z]+)?|biome\.jsonc?|\.oxlintrc\.json|oxlint\.json|deno\.jsonc?|\.xo-config(\.[a-z]+)?)$/,
        ) || /"(eslintConfig|eslint|@biomejs\/biome|oxlint|xo)"/.test(pkgJson(rd, fs)),
      ),
    go: (_rd, fs) => yn(hasBase(fs, /^\.golangci\.(ya?ml|toml|json)$/)),
    rust: (rd, fs) =>
      yn(hasBase(fs, /^\.?clippy\.toml$/) || /clippy/.test(text(rd, ciFiles(fs)))),
    python: (rd, fs) =>
      yn(
        hasBase(fs, /^(ruff|\.ruff)\.toml$|^\.flake8$|^\.?pylintrc$/) ||
          /\[tool\.(ruff|pylint|flake8)/.test(pyproject(rd, fs)),
      ),
    ruby: (_rd, fs) => yn(hasBase(fs, /^\.rubocop\.yml$/)),
    java: (rd, fs) =>
      yn(
        hasPath(fs, /(^|\/)(checkstyle|pmd|spotbugs)[\w.-]*\.xml$/) ||
          /checkstyle|pmd|spotbugs|detekt/.test(buildFiles(rd, fs)),
      ),
  });

export const detectTypeCheckerConfigured: Detector = (r) =>
  perToolchain(r, {
    node: (rd, fs) => {
      if (hasBase(fs, /^tsconfig(\.[\w-]+)?\.json$/)) return "pass";
      // Plain JavaScript: only fail if TypeScript is declared or its sources exist without a tsconfig.
      const usesTs =
        /"typescript"/.test(pkgJson(rd, fs)) ||
        fs.some((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts"));
      return usesTs ? "fail" : "n/a";
    },
    python: (rd, fs) =>
      yn(
        hasBase(fs, /^(mypy\.ini|\.mypy\.ini|pyrightconfig\.json|pytype\.cfg)$/) ||
          /\[tool\.(mypy|pyright|pytype)/.test(pyproject(rd, fs)) ||
          /\[mypy/.test(text(rd, fs.filter((f) => base(f) === "setup.cfg"))),
      ),
    // Ruby has only optional checkers: pass when one is present, otherwise n/a.
    ruby: (_rd, fs) => (hasPath(fs, /(^|\/)(sorbet\/config|Steepfile)$/) ? "pass" : "n/a"),
    // Go, Rust, Java: the compiler type-checks; there is nothing to configure -> n/a (default).
  });

export const detectUnitTestsExist: Detector = (r) => yn(files(r).some((f) => isTestFile(r, f)));

// ---------- Level 2 ----------

export const detectAgentInstructionsPresent: Detector = (r) =>
  yn(rootDoc(files(r), /^(AGENTS|CLAUDE)\.md$/).length > 0);

const BUILD_CMD =
  /\b(npm|yarn|pnpm|bun|cargo|go|make|mvn|gradle|\.\/gradlew|gradlew|task|just|rake|bundle exec rake|python -m build|poetry|uv)\s+(run\s+)?(build|compile|install|package|assemble)\b/i;
const TEST_CMD =
  /\b(npm|yarn|pnpm|bun|cargo|go|make|mvn|gradle|\.\/gradlew|gradlew|task|just|rake|bundle exec rake|poetry run|uv run)\s+(run\s+)?(test|tests|nextest|check)\b|\b(pytest|rspec|vitest|jest|tox)\b/i;

export const detectBuildTestDocumented: Detector = (r) => {
  const fs = files(r);
  const docs = fs.filter(
    (f) =>
      rootDoc([f], /^(readme|agents|claude|contributing|development)(\.[a-z]+)?$/i).length > 0 ||
      /^docs\/[^/]+\.md$/i.test(f),
  );
  const t = text(r, docs);
  return yn(BUILD_CMD.test(t) && TEST_CMD.test(t));
};

export const detectDependenciesPinned: Detector = (r) =>
  perToolchain(r, {
    node: (_rd, fs) =>
      yn(hasBase(fs, /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/)),
    rust: (_rd, fs) => yn(hasBase(fs, /^Cargo\.lock$/)),
    // go.mod pins exact module versions; go.sum adds checksums.
    go: () => "pass",
    python: (rd, fs) =>
      yn(
        hasBase(fs, /^(poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock)$/) ||
          fs.some(
            (f) =>
              /^requirements[\w.-]*\.txt$/.test(base(f)) && /^[\w.-]+==/m.test(rd.read(f) ?? ""),
          ),
      ),
    ruby: (_rd, fs) => yn(hasBase(fs, /^Gemfile\.lock$/)),
    // Gradle has opt-in lockfiles; Maven has none (versions are pinned in the pom) -> n/a.
    java: (_rd, fs) =>
      hasBase(fs, /^build\.gradle(\.kts)?$/) ? yn(hasBase(fs, /^gradle\.lockfile$/)) : "n/a",
  });

export const detectFormatterConfigured: Detector = (r) =>
  perToolchain(r, {
    node: (rd, fs) =>
      yn(
        hasBase(
          fs,
          /^(biome\.jsonc?|\.prettierrc(\.[a-z]+)?|prettier\.config\.[cm]?[jt]s|dprint\.json|\.dprint\.json|deno\.jsonc?)$/,
        ) || /"(prettier|@biomejs\/biome|dprint)"/.test(pkgJson(rd, fs)),
      ),
    // gofmt is the canonical formatter and needs no configuration.
    go: () => "pass",
    rust: (rd, fs) =>
      yn(hasBase(fs, /^\.?rustfmt\.toml$/) || /cargo fmt/.test(text(rd, ciFiles(fs)))),
    python: (rd, fs) =>
      yn(
        hasBase(fs, /^(ruff|\.ruff)\.toml$|^\.style\.yapf$/) ||
          /\[tool\.(black|ruff|yapf|isort)/.test(pyproject(rd, fs)),
      ),
    ruby: (_rd, fs) => yn(hasBase(fs, /^\.rubocop\.yml$/)),
    java: (rd, fs) => yn(/spotless|google-java-format|ktfmt|ktlint/.test(buildFiles(rd, fs))),
  });

/** Hook files per accepted form: Lefthook, pre-commit framework, husky/hooks directories. */
const HOOK_CONFIG_FILE =
  /^(\.pre-commit-config\.ya?ml|\.?lefthook(-local)?\.ya?ml|\.huskyrc(\.[a-z]+)?)$/;
/** Only the pre-commit script counts; pre-push, commit-msg etc. do not run at commit time. */
const HOOK_DIR_FILE = /^(\.husky|\.githooks|\.git-hooks)\/pre-commit$/;
const HOOK_PKG_KEYS = [
  "lint-staged",
  "simple-git-hooks",
  "husky",
  "lefthook",
] as const;

/**
 * Named lint/format tools, or a generic `lint`/`fmt`/`format` task invoked through a
 * runner (`bun run lint`, `make fmt`). Bare `lint`/`fmt`/`format` words are not enough:
 * they appear in unrelated hook ids (`pretty-format-json`), flags (`--format json`) and paths.
 */
const HOOK_LINT_FORMAT =
  /\b(eslint|oxlint|biome|prettier|dprint|golangci-lint|gofmt|goimports|clippy|rustfmt|cargo\s+fmt|ruff|flake8|pylint|black|isort|autopep8|yapf|rubocop|checkstyle|detekt|spotless|ktlint|ktfmt|google-java-format|(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?|make\s+|just\s+)(?:lint|fmt|format))\b/i;

const dropComments = (t: string): string => t.replace(/^[ \t]*#.*$/gm, "");

/** The hook-defining parts of package.json: only the staged-files runner / hook keys, not scripts. */
function hookPkgText(r: ReadinessReader, fs: readonly string[]): string {
  const parts: string[] = [];
  for (const f of fs.filter((x) => base(x) === "package.json")) {
    try {
      const pkg = JSON.parse(r.read(f) ?? "") as Record<string, unknown>;
      for (const k of HOOK_PKG_KEYS)
        if (pkg[k] !== undefined) parts.push(JSON.stringify(pkg[k]));
    } catch {
      // unparseable manifest: no hook configuration to read
    }
  }
  return parts.join("\n");
}

export interface PreCommitAssessment {
  result: CheckResult;
  /** What the hooks fail to run; empty on pass. A repo with no hook config reports both. */
  missing: ("a lint or format command" | "a secret scan")[];
  configured: boolean;
}

/**
 * Content-aware pre-commit check: the hook configuration (Lefthook, pre-commit
 * framework, hooks-directory scripts, or a package-manifest staged-files runner)
 * must run a lint or format command AND a secret scanner.
 */
export function assessPreCommit(r: ReadinessReader): PreCommitAssessment {
  const fs = files(r);
  const hookFiles = fs.filter(
    (f) => HOOK_CONFIG_FILE.test(base(f)) || HOOK_DIR_FILE.test(f),
  );
  const pkgText = hookPkgText(r, fs);
  const configured = hookFiles.length > 0 || pkgText !== "";
  // `lint-staged` is a runner, not a linter; its own config is read from the manifest.
  const content = `${dropComments(text(r, hookFiles))}\n${pkgText}`.replace(
    /lint-staged/gi,
    "",
  );
  const missing: PreCommitAssessment["missing"] = [];
  if (!HOOK_LINT_FORMAT.test(content)) missing.push("a lint or format command");
  if (!SECRET_SCANNER.test(content)) missing.push("a secret scan");
  return {
    result: yn(configured && missing.length === 0),
    missing,
    configured,
  };
}

export const detectPreCommitConfigured: Detector = (r) =>
  assessPreCommit(r).result;

/** Reason text for a failing pre-commit check, naming what the hooks are missing. */
export function preCommitFailReason(r: ReadinessReader): string {
  const a = assessPreCommit(r);
  if (!a.configured) return "no pre-commit hook configuration found";
  return `pre-commit hooks do not run ${a.missing.join(" or ")}`;
}

export const detectToolVersionsPinned: Detector = (r) => {
  const fs = files(r);
  return yn(
    hasBase(
      fs,
      /^(\.tool-versions|\.?mise\.toml|\.nvmrc|\.node-version|\.python-version|\.ruby-version|\.go-version|\.sdkmanrc|rust-toolchain(\.toml)?|flake\.nix|devcontainer\.json|\.devcontainer\.json|Dockerfile(\.[\w-]+)?|[\w-]+\.Dockerfile|\.java-version)$/,
    ) || hasPath(fs, /^\.devcontainer\//),
  );
};

export const detectCodeownersPresent: Detector = (r) =>
  yn(files(r).some((f) => /^(\.github\/|docs\/)?CODEOWNERS$/.test(f)));

// ---------- Level 3 ----------

const LINT_CI = /\b(lint|eslint|oxlint|biome\s+(check|lint|ci)|golangci-lint|clippy|ruff|flake8|pylint|rubocop|checkstyle|detekt)\b/i;
const TYPECHECK_CI = /\b(tsc|tsgo|vue-tsc|typecheck|type-check|type_check|mypy|pyright|pytype|srb\s+tc|steep\s+check)\b/i;

/** CI invokes a linter (any recognised CI system). */
export const ciRunsLint = (r: ReadinessReader): boolean => LINT_CI.test(ciText(r));

/** CI invokes a type checker (any recognised CI system). */
export const ciRunsTypecheck = (r: ReadinessReader): boolean => TYPECHECK_CI.test(ciText(r));

export const detectCiRunsLintTypecheck: Detector = (r) => {
  const toolchains = detectToolchains(r);
  if (toolchains.length === 0) return "n/a";
  const needsTypecheck = detectTypeCheckerConfigured(r) !== "n/a";
  return yn(ciRunsLint(r) && (!needsTypecheck || ciRunsTypecheck(r)));
};

const TEST_CI =
  /\b(npm|yarn|pnpm|bun)\s+(run\s+)?test\b|\bbun\s+test\b|\bgo\s+test\b|\bcargo\s+(test|nextest)\b|\bpytest\b|\b(mvn|\.\/mvnw)\b[^\n]*\b(test|verify)\b|\bgradlew?\b[^\n]*\b(test|check|build)\b|\brspec\b|\brake\s+(test|spec)\b|\bmake\s+(test|check|ci)\b|\btask\s+(test|ci)\b|\b(vitest|jest|playwright\s+test)\b/i;

export const detectCiRunsTests: Detector = (r) => yn(TEST_CI.test(ciText(r)));

export const detectSmokeE2eLayerExists: Detector = (r) =>
  yn(
    files(r).some(
      (f) =>
        (isSource(f) &&
          (/(^|\/)(e2e|smoke|end-to-end|cypress)\//i.test(f) ||
            /[._-](e2e|smoke)[._-]/i.test(base(f)) ||
            /\.(e2e|smoke)\.[a-z]+$/i.test(base(f)))) ||
        /^(playwright|cypress)\.config\.[cm]?[jt]s$/.test(base(f)),
    ),
  );

export const detectSecretScanningCi: Detector = (r) =>
  yn(SECRET_SCANNER.test(ciText(r)));

// Trivy is deliberately absent: the security patrol excludes it. Grype stays so a
// repo that only scans published images still passes.
const DEP_SCAN_CI =
  /\b(npm audit|yarn audit|pnpm audit|bun audit|cargo audit|cargo deny|govulncheck|pip-audit|bundler-audit|osv-scanner|snyk|dependency-review-action|grype)\b/i;

export const detectDependencyAutomation: Detector = (r) => {
  const fs = files(r);
  return yn(
    hasPath(fs, /^\.github\/dependabot\.ya?ml$/) ||
      hasBase(fs, /^(\.?renovate(\.json5?)?|\.renovaterc(\.json)?)$/) ||
      /"renovate"/.test(pkgJson(r, fs)),
  );
};

/** A CI workflow runs a recognised dependency scanner (allowed-to-fail and non-required steps count). */
export const detectCveScanCi: Detector = (r) => yn(DEP_SCAN_CI.test(ciText(r)));

/** A valid `.shipwright/security.yml` exists (the patrol's `posture-security-contract-missing` loader; invalid counts as missing). */
export const detectSecurityContractPresent: Detector = (r) => {
  const listed = new Set(files(r));
  const read = (p: string): string | null =>
    listed.has(p) ? (r.read(p) ?? null) : null;
  return yn(loadSecurityContractWith(read).status === "valid");
};

/** One CI workflow file runs a recognised SAST tool and uploads a named SARIF artifact (the patrol's shared predicate). */
export const detectSastScanCi: Detector = (r) =>
  yn(
    detectSastInCi(
      ciFiles(files(r))
        .filter((f) => f.startsWith(".github/workflows/"))
        .sort()
        .map((f) => r.read(f) ?? ""),
    ),
  );

/** Dependency/manifest text across toolchains, for library-presence checks. */
function manifestText(r: ReadinessReader, fs: string[]): string {
  return text(
    r,
    fs.filter((f) =>
      /^(package\.json|go\.mod|Cargo\.toml|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|Gemfile|pom\.xml|build\.gradle(\.kts)?|\.env\.(example|sample))$/.test(
        base(f),
      ),
    ),
  );
}

// ---------- observability providers ----------
//
// Two evidence levels. Single-purpose tools (Sentry, Bugsnag, Rollbar, Loki clients, ...) count
// from a dependency alone. Multi-purpose vendors (Datadog, PostHog, New Relic, OTel) count only
// with a usage marker for the category: Datadog tracing/metrics via its APM or DogStatsD client,
// Datadog logging via DD_LOGS_INJECTION, a logs transport or `logs_enabled` in datadog.yaml,
// PostHog only for error tracking and only with exception-capture config or calls.

/** Config files that carry usage markers; lockfiles and CI are deliberately not read. */
const OBS_CONFIG_FILE =
  /^(datadog\.ya?ml|\.env[\w.-]*|docker-compose[\w.-]*\.ya?ml|compose(\.[\w-]+)?\.ya?ml|Dockerfile[\w.-]*|[\w.-]+\.(alloy|river)|(promtail|loki|tempo|mimir|alloy|pyroscope)[\w.-]*\.(ya?ml|alloy|river)|newrelic\.(ya?ml|js|ini|cfg))$/;

interface ObsContext {
  fs: string[];
  /** Dependency manifests (and .env examples). */
  manifest: string;
  /** Manifests plus non-test source and observability config files. */
  usage: string;
}

function usageText(r: ReadinessReader, fs: string[], manifest: string): string {
  const usageFiles = fs.filter(
    (f) => (isSource(f) && !isTestFile(r, f)) || OBS_CONFIG_FILE.test(base(f)),
  );
  return `${manifest}\n${text(r, usageFiles)}`;
}

/** Pass on a dependency match, a file-name match, or a usage-marker predicate (lazily read). */
function observabilityCheck(
  r: ReadinessReader,
  depRe: RegExp,
  evidence: (c: ObsContext) => boolean,
  extra?: (fs: string[]) => boolean,
): CheckResult {
  const fs = files(r);
  if (detectToolchains(r).length === 0) return "n/a";
  const manifest = manifestText(r, fs);
  if (depRe.test(manifest) || (extra?.(fs) ?? false)) return "pass";
  return yn(evidence({ fs, manifest, usage: usageText(r, fs, manifest) }));
}

const readsMatching = (r: ReadinessReader, fs: string[], file: RegExp, content: RegExp): boolean =>
  fs.some((f) => file.test(base(f)) && content.test(r.read(f) ?? ""));

const DATADOG_ANY = /dd-trace|ddtrace|dd-java-agent|dogstatsd|@datadog\/|datadog/i;
const DATADOG_LOGS =
  /\bDD_LOGS_INJECTION\b|\b(datadog-winston|winston-datadog|pino-datadog(-transport)?|datadog-transport|serilog\.sinks\.datadog\w*|datadog-logback|DatadogLogHandler)\b/i;
const GRAFANA_LOGS =
  /\b(pino-loki|winston-loki|python-logging-loki|logging-loki|logrus-loki|loki-logback-appender|loki4j|promtail|otlploggrpc|otlploghttp|opentelemetry-appender[\w-]*)\b|grafana\/(loki|promtail|alloy)|@opentelemetry\/(sdk-logs|api-logs|exporter-logs-otlp-[\w-]+)|opentelemetry\.sdk\._logs|go\.opentelemetry\.io\/otel\/(sdk\/)?log\b|OTEL_LOGS_EXPORTER\s*[=:]\s*["']?(?!none\b)\w/i;
const NEWRELIC_LOGS =
  /newrelic[\w/-]*enricher|newrelic[-_]logg?ing|NEW_RELIC_APPLICATION_LOGGING_FORWARDING_ENABLED\s*[=:]\s*["']?true/i;

export const detectStructuredLogging: Detector = (r) =>
  observabilityCheck(
    r,
    /\b(pino|winston|bunyan|roarr|zap|zerolog|logrus|structlog|loguru|python-json-logger|semantic_logger|lograge|ougai|logstash-logback-encoder|log4j-layout-template-json|tracing-subscriber|slog)\b/i,
    ({ fs, usage }) =>
      DATADOG_LOGS.test(usage) ||
      GRAFANA_LOGS.test(usage) ||
      NEWRELIC_LOGS.test(usage) ||
      readsMatching(r, fs, /^datadog\.ya?ml$/, /^\s*logs_enabled:\s*true\b/m) ||
      readsMatching(r, fs, /\.(alloy|river)$/, /\bloki\.(write|source)/),
    // Go's stdlib slog is imported, not declared in go.mod.
    (fs) =>
      fs.some((f) => f.endsWith(".go") && /"log\/slog"/.test(r.read(f) ?? "")) ||
      hasBase(fs, /^(loki|promtail)[\w.-]*\.ya?ml$/),
  );

const POSTHOG_EXCEPTIONS =
  /\b(captureException|capture_exception|capture_exceptions|enableExceptionAutocapture|enable_exception_autocapture|exception_autocapture|exceptionAutocapture)\b/;
const DATADOG_ERRORS = /\bdatadogRum\.addError\b|\bDD_ERROR_TRACKING\w*|\bset_exc_info\b|\bset_traceback\b|setTag\(\s*["']error["']/;
const NEWRELIC_ERRORS = /\b(noticeError|notice_error|NoticeError)\b/;

export const detectErrorTrackingConfigured: Detector = (r) =>
  observabilityCheck(
    r,
    /\b(@sentry\/[\w-]+|sentry[-_]sdk|sentry-go|sentry|sentry-ruby|sentry-rails|io\.sentry|bugsnag|rollbar|honeybadger|airbrake|raygun)\b/i,
    ({ manifest, usage }) =>
      (DATADOG_ANY.test(manifest) && DATADOG_ERRORS.test(usage)) ||
      (/posthog/i.test(manifest) && POSTHOG_EXCEPTIONS.test(usage)) ||
      (/\bnewrelic\b|new_relic|@newrelic\//i.test(manifest) && NEWRELIC_ERRORS.test(usage)),
    (fs) => hasBase(fs, /^(sentry\.properties|sentry\.[\w.]*config\.[cm]?[jt]s|\.sentryclirc)$/),
  );

export const detectPreviewEnvironment: Detector = (r) => {
  const fs = files(r);
  const entry =
    hasBase(fs, /^(docker-compose[\w.-]*\.ya?ml|compose(\.[\w-]+)?\.ya?ml|Tiltfile|skaffold\.ya?ml)$/) ||
    hasPath(fs, /^preview\//) ||
    /^(preview|up|stack):/m.test(text(r, fs.filter((f) => base(f) === "Makefile"))) ||
    /^\s{2}(preview|up|stack):/m.test(text(r, fs.filter((f) => /^Taskfile\.ya?ml$/.test(base(f))))) ||
    /"(preview|up|stack)"\s*:/.test(pkgJson(r, fs));
  if (!entry) return "fail";
  // A single CI workflow must both run the bring-up entry point and the smoke/e2e layer.
  // The bare word "preview" and a generic `test` step do not count.
  const hit = ciFiles(fs).some((f) => {
    const t = r.read(f) ?? "";
    return (
      /(docker[- ]compose\s+(-f\s+\S+\s+)?up|tilt\s+ci|skaffold\s+(run|dev)|\b(make|task|npm run|bun run|pnpm|yarn)\s+(preview|up|stack)\b)/i.test(
        t,
      ) && /(e2e|smoke|playwright|cypress)/i.test(t)
    );
  });
  return yn(hit);
};

// ---------- Level 4 ----------

/** The repo's merged pattern set, or undefined when its files do not load. */
function loadRepoPatterns(r: ReadinessReader): PatternSet | undefined {
  const fs = files(r);
  try {
    return loadPatterns({
      repoRoot: "",
      defaultsDir: PLUGIN_DEFAULTS_DIR,
      source: {
        list: (dir) =>
          fs.filter((f) => f === `${dir}/${base(f)}`).map((f) => base(f)),
        read: (p) => {
          const content = r.read(p);
          if (content === undefined) throw new Error("unreadable");
          return content;
        },
      },
    });
  } catch (e) {
    if (e instanceof PatternError) return undefined;
    throw e;
  }
}

const isDefaultPattern = (id: string): boolean =>
  id.startsWith(`${DEFAULT_NAMESPACE}/`);

/**
 * An `enforce` pattern declared in the repo's own `.shipwright/patterns/` (a new
 * one or an `extends` of a default). Shipped defaults apply to every repo
 * without being declared, so they do not count; exemplars enforce nothing.
 */
export const detectPatternsDeclared: Detector = (r) =>
  yn(
    loadRepoPatterns(r)?.patterns.some(
      (p) => p.kind === "enforce" && !isDefaultPattern(p.id),
    ) ?? false,
  );

function patternsFailReason(r: ReadinessReader): string {
  return loadRepoPatterns(r)
    ? `no enforce pattern declared in ${PATTERNS_DIR} (shipped defaults alone do not count)`
    : `pattern files in ${PATTERNS_DIR} do not load; run pattern-check for the errors`;
}

export interface PatternAdoption {
  /** Defaults that run unchanged: not extended or disabled, and applicable. */
  on: number;
  /** Defaults a repo pattern `extends`. */
  extended: number;
  /** Defaults disabled with a reason (and not extended). */
  disabled: number;
}

/** How the repo uses the shipped defaults; undefined when patterns do not load. */
export function patternAdoption(
  r: ReadinessReader,
): PatternAdoption | undefined {
  const set = loadRepoPatterns(r);
  if (!set) return undefined;
  const fs = files(r);
  return {
    on: set.patterns.filter((p) => isDefaultPattern(p.id) && applicable(fs, p))
      .length,
    extended: set.extended.length,
    disabled: set.disabled.filter((d) => !set.extended.includes(d.id)).length,
  };
}

export const detectPatternGateInCi: Detector = (r) => {
  const fs = files(r);
  return yn(ciRunsPatternCheck(fs, ciFiles(fs), (p) => r.read(p)));
};

const MAX_LINES = LARGE_FILE_LINES;
const MAX_RATIO = LARGE_FILE_MAX_PERCENT / 100;

function lineCount(content: string): number {
  if (content === "") return 0;
  const n = content.split("\n").length;
  return content.endsWith("\n") ? n - 1 : n;
}

export const detectLargeFilesWithinLimit: Detector = (r) => {
  let total = 0;
  let large = 0;
  for (const f of files(r).filter(isSource)) {
    const content = r.read(f);
    if (content === undefined) continue;
    total += 1;
    if (lineCount(content) > MAX_LINES) large += 1;
  }
  if (total === 0) return "n/a";
  return yn(large / total <= MAX_RATIO);
};

const GRAFANA_TRACING_METRICS =
  /pyroscope|grafana-agent|grafana\/(tempo|mimir|alloy)|(tempo|mimir)-distributed|\bgrafana-(tempo|mimir)\b/i;

// Sentry server SDKs only, matched per manifest so each name is exact: browser and mobile
// packages (@sentry/browser, @sentry/react, @sentry/react-native, sentry-android, ...) are absent.
const SENTRY_SERVER_SDKS: readonly (readonly [manifest: RegExp, dependency: RegExp])[] = [
  [
    /^package\.json$/,
    /"@sentry\/(node|node-core|bun|deno|nestjs|nextjs|serverless|aws-serverless|google-cloud-serverless|cloudflare|vercel-edge|remix|sveltekit|nuxt|astro|solidstart|react-router|tanstackstart-react|hono|elysia)"\s*:/,
  ],
  [/^(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/, /(^|["'])sentry[-_]sdk(?![\w-])/im],
  [/^go\.mod$/, /github\.com\/getsentry\/sentry-go(?![\w-])/],
  [/^Gemfile$/, /\bgem\s+['"]sentry-(ruby|rails)['"]/],
  [
    /^(pom\.xml|build\.gradle(\.kts)?)$/,
    /io\.sentry(:|\s*<\/groupId>\s*<artifactId>\s*)sentry(?!-android|-compose)|io\.sentry\.jvm\.gradle/,
  ],
  [/^Cargo\.toml$/, /^\s*sentry\s*(\.\w+\s*)?=|^\[[^\]\n]*dependencies\.sentry\]/m],
];

// A count, gauge or distribution sent through a Sentry SDK: `metrics.<kind>(` with an argument
// (JS, Python, Ruby; Java's `metrics().<kind>(`), Rust's `metrics::<kind>(` and Go's meter methods.
const SENTRY_METRIC_CALL =
  /\bmetrics(\(\))?\s*\??\.\s*(count|gauge|distribution)\s*(\?\.)?\(\s*[^\s)]|\bmetrics::(counter|gauge|distribution)\(|[Mm]eter(\([^()\n]*\))?\.(Count|Gauge|Distribution)\(/;

/** A Sentry server SDK is declared and non-test source sends a metric; the SDK alone sends none. */
const sendsSentryMetrics = (r: ReadinessReader, fs: string[]): boolean =>
  SENTRY_SERVER_SDKS.some(([manifest, dependency]) => readsMatching(r, fs, manifest, dependency)) &&
  fs.some((f) => isSource(f) && !isTestFile(r, f) && SENTRY_METRIC_CALL.test(r.read(f) ?? ""));

export const detectTracingMetricsInstrumented: Detector = (r) =>
  observabilityCheck(
    r,
    // dd-trace/ddtrace and DogStatsD only: @datadog/browser-* (RUM, browser logs) is not tracing,
    // and New Relic's logging enrichers are logging-only. The Python `datadog` package (DogStatsD)
    // counts only as a line-anchored requirement (`datadog==x`, `datadog = "x"`), a Ruby gem
    // (`gem 'datadog'`) or a quoted PEP 621 entry (`"datadog>=0.49"`), so npm's
    // `"@datadog/browser-rum"` and `datadog-api-client` do not match.
    /\b(opentelemetry[\w./@-]*|@opentelemetry\/[\w-]+|otel|prom-client|prometheus[\w_-]*|client_golang|dd-trace|ddtrace|dd-java-agent|dogstatsd|datadog-go|datadog-metrics|datadog-lambda|micrometer[\w-]*|statsd|newrelic(?![\w/-]*enricher|[-_]logg)|new_relic|honeycomb|elastic-apm)\b|^datadog\s*([=<>~!]|$)|\bgem\s+['"]datadog['"]|["']datadog\s*[=<>~!\[;"']/im,
    ({ fs, usage }) =>
      GRAFANA_TRACING_METRICS.test(usage) ||
      (readsMatching(r, fs, /\.(alloy|river)$/, /\b(prometheus\.remote_write|otelcol\.exporter|pyroscope\.write)/)) ||
      sendsSentryMetrics(r, fs),
    (fs) =>
      hasBase(fs, /^(otel[\w-]*collector[\w-]*|otel-config|prometheus)\.ya?ml$/) ||
      hasBase(fs, /^(tempo|mimir|pyroscope)[\w.-]*\.ya?ml$/),
  );

// A deploy definition: a rollout resource or a progressive-delivery tool. The bare word
// "canary" (or "blue-green") in an unrelated YAML file does not count.
const ROLLOUT_DEFINITION =
  /\bkind:\s*Rollout\b|\bargo-?rollouts?\b|\bflagger\b|\bprogressive[-_ ]delivery\b|\btraffic[-_ ]split\b|\bkind:\s*Canary\b[\s\S]*\bflagger\b/i;

// Paths where a staging+production mention actually describes a deploy pipeline.
const DEPLOY_PATH = /(^|\/)(deploy|deployment|deployments|k8s|kubernetes|helm|charts|infra|terraform)\//;
const LOCKFILE = /(^|\/)(pnpm-lock\.ya?ml|yarn\.lock|[\w.-]+\.lock|package-lock\.json)$/;

// In CI files, distinct staged environments must be named as deploy targets
// (an `environment:` key or a deploy/release/promote command), not mentioned in passing.
const targets = (t: string, env: RegExp): boolean =>
  new RegExp(`environment:\\s*(name:\\s*)?["']?${env.source}\\b`, "i").test(t) ||
  new RegExp(`\\b(deploy|release|promote)\\S*[^\\n]*\\b${env.source}\\b`, "i").test(t);

export const detectStagedCanaryDeploy: Detector = (r) => {
  const fs = files(r);
  const yamlOrTf = fs.filter((f) => CI_FILE.test(f) || (/\.(ya?ml|tf)$/.test(f) && !LOCKFILE.test(f)));
  if (ROLLOUT_DEFINITION.test(text(r, yamlOrTf))) return "pass";
  const ci = text(r, ciFiles(fs));
  if (targets(ci, /staging/) && targets(ci, /(production|prod)/)) return "pass";
  // Deploy-ish definitions (IaC and deploy-path YAML) naming both environments.
  const deployFiles = fs.filter(
    (f) => !CI_FILE.test(f) && !LOCKFILE.test(f) && (f.endsWith(".tf") || (DEPLOY_PATH.test(f) && /\.ya?ml$/.test(f))),
  );
  const t = text(r, deployFiles);
  return yn(/\bstaging\b/i.test(t) && /\b(production|prod)\b/i.test(t));
};

// A link checker or a docs command check run by CI. A bare mention of "link" or "docs" does not count.
const DOCS_CI_CHECK =
  /\b(lychee|markdown-link-check|linkcheck|link-?checker|linkinator|htmltest|muffet|broken-link-checker|blc|remark-validate-links|mlc|markdown-link-validator|docs?[-_ ](command|cmd)s?[-_ ]check|check[-_ ](docs|links)|(docs|links)[-_ ]check|verify[-_ ]docs|docs:(check|verify|test))\b/i;

export const detectDocsLinksCommandsCi: Detector = (r) => yn(DOCS_CI_CHECK.test(ciText(r)));

// ---------- registry ----------

/** Check id -> detector. Every key must exist in READINESS_CATALOGUE. */
export const DETECTORS: Readonly<Record<string, Detector>> = {
  "readme-present": detectReadmePresent,
  "linter-configured": detectLinterConfigured,
  "type-checker-configured": detectTypeCheckerConfigured,
  "unit-tests-exist": detectUnitTestsExist,
  "agent-instructions-present": detectAgentInstructionsPresent,
  "build-test-documented": detectBuildTestDocumented,
  "dependencies-pinned": detectDependenciesPinned,
  "formatter-configured": detectFormatterConfigured,
  "pre-commit-configured": detectPreCommitConfigured,
  "tool-versions-pinned": detectToolVersionsPinned,
  "codeowners-present": detectCodeownersPresent,
  "ci-runs-lint-typecheck": detectCiRunsLintTypecheck,
  "ci-runs-tests": detectCiRunsTests,
  "smoke-e2e-layer-exists": detectSmokeE2eLayerExists,
  "secret-scanning-ci": detectSecretScanningCi,
  "dependency-automation": detectDependencyAutomation,
  "cve-scan-ci": detectCveScanCi,
  "security-contract-present": detectSecurityContractPresent,
  "sast-scan-ci": detectSastScanCi,
  "structured-logging": detectStructuredLogging,
  "error-tracking-configured": detectErrorTrackingConfigured,
  "preview-environment": detectPreviewEnvironment,
  "large-files-within-limit": detectLargeFilesWithinLimit,
  "tracing-metrics-instrumented": detectTracingMetricsInstrumented,
  "staged-canary-deploy": detectStagedCanaryDeploy,
  "docs-links-commands-ci": detectDocsLinksCommandsCi,
  "patterns-declared": detectPatternsDeclared,
  "pattern-gate-in-ci": detectPatternGateInCi,
};

type Verdict = "pass" | "fail" | "n/a";

/** Short human reason per check id and verdict (every check has all three). */
const REASONS: Readonly<Record<string, Readonly<Record<Verdict, string>>>> = {
  "readme-present": {
    pass: "README found at the repo root",
    fail: "no README at the repo root",
    "n/a": "README check does not apply",
  },
  "linter-configured": {
    pass: "linter configuration found for the detected toolchain",
    fail: "no linter configuration found for the detected toolchain",
    "n/a": "no toolchain with a linter was detected",
  },
  "type-checker-configured": {
    pass: "type checker configuration found",
    fail: "TypeScript or typed Python in use but no type checker configuration found",
    "n/a": "the detected toolchain has no separate type checker to configure",
  },
  "unit-tests-exist": {
    pass: "test files found",
    fail: "no test files found",
    "n/a": "unit-test check does not apply",
  },
  "agent-instructions-present": {
    pass: "AGENTS.md or CLAUDE.md found at the repo root",
    fail: "no AGENTS.md or CLAUDE.md at the repo root",
    "n/a": "agent-instructions check does not apply",
  },
  "build-test-documented": {
    pass: "build and test commands documented in the docs",
    fail: "build and test commands not both documented in README, CLAUDE.md, AGENTS.md or docs/",
    "n/a": "build/test documentation check does not apply",
  },
  "dependencies-pinned": {
    pass: "a lockfile or exact pins found",
    fail: "no lockfile or exact dependency pins found",
    "n/a": "the detected toolchain has no lockfile convention",
  },
  "formatter-configured": {
    pass: "formatter configuration found for the detected toolchain",
    fail: "no formatter configuration found for the detected toolchain",
    "n/a": "no toolchain with a formatter was detected",
  },
  "pre-commit-configured": {
    pass: "pre-commit hooks run a lint or format command and a secret scan",
    fail: "pre-commit hooks do not run a lint or format command and a secret scan",
    "n/a": "pre-commit check does not apply",
  },
  "tool-versions-pinned": {
    pass: "tool-version file, container or devcontainer found",
    fail: "no tool-version file, container or devcontainer found",
    "n/a": "tool-version check does not apply",
  },
  "codeowners-present": {
    pass: "CODEOWNERS file found",
    fail: "no CODEOWNERS file found",
    "n/a": "CODEOWNERS check does not apply",
  },
  "ci-runs-lint-typecheck": {
    pass: "CI runs lint and type check",
    fail: "CI does not run both lint and type check",
    "n/a": "no recognised toolchain, so the lint/type-check CI check does not apply",
  },
  "ci-runs-tests": {
    pass: "CI runs tests",
    fail: "no test command found in CI configuration",
    "n/a": "CI test check does not apply",
  },
  "smoke-e2e-layer-exists": {
    pass: "smoke or end-to-end tests found",
    fail: "no smoke or end-to-end tests found",
    "n/a": "smoke/e2e check does not apply",
  },
  "secret-scanning-ci": {
    pass: "secret scanning found in CI",
    fail: "no secret scanning found in CI",
    "n/a": "secret-scanning check does not apply",
  },
  "dependency-automation": {
    pass: "dependency update bot configuration found",
    fail: "no Dependabot or Renovate configuration found",
    "n/a": "dependency-automation check does not apply",
  },
  "cve-scan-ci": {
    pass: "dependency vulnerability scan found in CI",
    fail: "no dependency vulnerability scanner found in any CI workflow",
    "n/a": "CVE scan check does not apply",
  },
  "security-contract-present": {
    pass: "a valid .shipwright/security.yml security contract found",
    fail: "no valid .shipwright/security.yml security contract (missing or invalid)",
    "n/a": "security-contract check does not apply",
  },
  "sast-scan-ci": {
    pass: "a CI workflow runs a recognised SAST tool and uploads a named SARIF artifact",
    fail: "no single CI workflow both runs a recognised SAST tool and uploads a named SARIF artifact",
    "n/a": "SAST scan check does not apply",
  },
  "structured-logging": {
    pass: "structured logging library or provider logs configuration found",
    fail: "no structured logging library or provider logs configuration found",
    "n/a": "no recognised toolchain, so the logging check does not apply",
  },
  "error-tracking-configured": {
    pass: "error tracking SDK, config or provider usage found",
    fail: "no error tracking SDK or config found",
    "n/a": "no recognised toolchain, so the error-tracking check does not apply",
  },
  "preview-environment": {
    pass: "preview stack entry point found and a CI workflow brings it up and runs tests",
    fail: "no preview stack entry point, or no CI workflow that brings it up and runs tests against it",
    "n/a": "preview-environment check does not apply",
  },
  "large-files-within-limit": {
    pass: "source files over 500 lines are at most 5% of source files",
    fail: "more than 5% of source files exceed 500 lines",
    "n/a": "no source files to measure",
  },
  "tracing-metrics-instrumented": {
    pass: "tracing or metrics library, provider configuration or Sentry metrics found",
    fail: "no tracing or metrics library found, and no Sentry server SDK with a metric call",
    "n/a": "no recognised toolchain, so the tracing/metrics check does not apply",
  },
  "staged-canary-deploy": {
    pass: "staged or canary deploy configuration found",
    fail: "no staged or canary deploy configuration found",
    "n/a": "staged-deploy check does not apply",
  },
  "docs-links-commands-ci": {
    pass: "link checker or docs command check found in CI",
    fail: "no link checker or docs command check step found in any CI workflow",
    "n/a": "docs links and commands check does not apply",
  },
  "patterns-declared": {
    pass: "the repo declares at least one enforce pattern",
    fail: "no enforce pattern declared by the repo",
    "n/a": "pattern declaration check does not apply",
  },
  "pattern-gate-in-ci": {
    pass: "CI runs pattern-check",
    fail: "no CI step runs pattern-check",
    "n/a": "pattern gate check does not apply",
  },
};

export interface DetectorOutcome {
  result: CheckResult;
  reason: string;
}

/** Checks whose fail reason says what is missing. */
const FAIL_REASONS: Readonly<
  Record<string, (r: ReadinessReader) => string>
> = {
  "pre-commit-configured": preCommitFailReason,
  "patterns-declared": patternsFailReason,
};

/** Same detectors as `runDetectors`, each with a short reason. Never `unknown`. */
export function runDetectorsWithReasons(
  reader: ReadinessReader,
): Record<string, DetectorOutcome> {
  return Object.fromEntries(
    Object.entries(runDetectors(reader)).map(([id, result]) => {
      const verdict: Verdict =
        result === "pass" || result === "n/a" ? result : "fail";
      const detailed = verdict === "fail" ? FAIL_REASONS[id] : undefined;
      const reason =
        detailed?.(reader) ?? REASONS[id]?.[verdict] ?? `${id}: ${result}`;
      return [id, { result, reason }];
    }),
  );
}

/** Run every detector against one reader (memoised so each file is read once). */
export function runDetectors(reader: ReadinessReader): Record<string, CheckResult> {
  const list = reader.listFiles();
  const cache = new Map<string, string | undefined>();
  const memo: ReadinessReader = {
    listFiles: () => list,
    read: (p) => {
      if (!cache.has(p)) cache.set(p, reader.read(p));
      return cache.get(p);
    },
  };
  return Object.fromEntries(Object.entries(DETECTORS).map(([id, d]) => [id, d(memo)]));
}
