/**
 * plugins/shipwright/scripts/environments-guidance.ts
 *
 * One guidance table for the environments patrol, keyed by check id. Each entry
 * states the check's goal, why it exists, exactly what the detector in
 * readiness-detectors.ts accepts, how to pick the smallest fit for the repo,
 * how to record that the goal is met another way, and how to waive the check.
 * Rendered into every finding's doc entry and planned task so a reader never has
 * to open the detector to learn how to pass.
 *
 * `toPass` is written from the detector. `criteria` lists the keywords that
 * text must keep stating; a unit test checks them against the text and the
 * detector so the two cannot drift apart silently.
 */

import { type EnvCheckId, MET_CHECK_IDS } from "./environments-checks.ts";

export interface CheckGuidance {
  /** What must be true, in one sentence, whatever the method. */
  goal: string;
  /** The outcome the check protects (1-2 sentences). */
  why: string;
  /** The exact criteria the detector accepts. */
  toPass: string;
  /** Keywords `toPass` must state (asserted by tests against the detector). */
  criteria: readonly string[];
  /** How to choose the smallest option that suits the repo's stack. */
  fitToRepo: string;
  /** How to waive the check for repos where it does not apply. */
  waiver: string;
}

// A one-line flow mapping: each guidance section renders as a single doc line.
const WAIVER =
  'If this check does not apply to this repo, waive it under `suppressions:` in .shipwright/suppressions.yml: `- {rule: environment, match: {check: <check-id>}, status: false_positive, reason: "why it does not apply", addedBy: "your-handle", date: YYYY-MM-DD}`. Set date to the day you add it. To defer it instead, use status: accepted_risk and add expires: YYYY-MM-DD. Waived checks create no finding or task.';

const metAnotherWay = (id: EnvCheckId) =>
  `If CI already proves this goal in a way the check does not recognise, record it under \`suppressions:\` in .shipwright/suppressions.yml instead of changing the setup: \`- {rule: environment, match: {check: ${id}}, status: met, reason: "how the goal is met, in one line", proof: {workflow: .github/workflows/ci.yml, job: job-id}, addedBy: "your-handle", date: YYYY-MM-DD}\`. The job must run on pull requests and its latest run on the default branch must have passed.`;

const waiver = (id: EnvCheckId) => WAIVER.replace("<check-id>", id);

export const ENV_GUIDANCE: Readonly<Record<EnvCheckId, CheckGuidance>> = {
  lockfile: {
    goal: "every install of a commit gets the same dependency versions from a committed lockfile",
    why: "Committed lockfiles make installs reproducible, so CI, agents and production build from the same dependency versions.",
    toPass:
      "Each detected toolchain has its lockfile committed: package-lock.json, npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml or bun.lock (Node); Cargo.lock (Rust); poetry.lock, uv.lock, Pipfile.lock, pdm.lock or a requirements*.txt with == pins (Python); Gemfile.lock (Ruby); gradle.lockfile when build.gradle exists (Java). Go passes through go.mod.",
    criteria: [
      "lockfile",
      "package-lock.json",
      "bun.lock",
      "Cargo.lock",
      "Gemfile.lock",
      "go.mod",
    ],
    fitToRepo:
      "Generate the lockfile with the package manager the repo already uses and commit it; do not switch package managers to satisfy the check.",
    waiver: waiver("lockfile"),
  },
  "tool-versions": {
    goal: "every machine that builds the repo uses the tool versions the repo pins",
    why: "Pinned runtime versions keep local, CI and agent environments on the same toolchain, so a build that passes in one place passes in all.",
    toPass:
      "The repo commits any one of: .tool-versions, mise.toml, .nvmrc, .node-version, .python-version, .ruby-version, .go-version, .sdkmanrc, rust-toolchain, flake.nix, devcontainer.json (or a .devcontainer/ directory), .java-version, or a Dockerfile.",
    criteria: [
      ".tool-versions",
      "mise.toml",
      ".nvmrc",
      "devcontainer.json",
      "Dockerfile",
    ],
    fitToRepo:
      "Pick the one file your toolchain already reads (for example .nvmrc for Node-only repos, mise.toml for several runtimes); one file is enough.",
    waiver: waiver("tool-versions"),
  },
  "preview-environment": {
    goal: "a PR that breaks the running app fails CI",
    why: "A preview environment lets every PR's source run as a whole stack and be tested before merge, so integration breakage shows up in the PR rather than after it.",
    toPass:
      "Two parts, both required. (1) A bring-up entry point that starts the stack from the checked-out source: a compose file (docker-compose*.yml, compose.yml), Tiltfile or skaffold.yaml, a preview/ directory, or a preview, up or stack target in a Makefile, Taskfile or package.json scripts. (2) One CI workflow that runs that entry point (docker compose up, tilt ci, skaffold run, or make/task/npm run preview|up|stack) and also runs the smoke or e2e layer (e2e, smoke, playwright or cypress).",
    criteria: ["bring-up", "compose", "preview", "CI workflow", "smoke", "e2e"],
    fitToRepo:
      "Choose the smallest setup that brings this repo's stack up from the PR's source: a compose file or a task target, plus a CI workflow that runs it and then the smoke or e2e tests. Extend an existing CI job before adding a new one, because CI minutes cost money. Any shape that does this passes; do not copy another project's setup.",
    waiver: waiver("preview-environment"),
  },
  "structured-logging": {
    goal: "production logs can be searched and filtered by field",
    why: "Structured logs can be queried and alerted on by field, which makes production behaviour debuggable by people and agents.",
    toPass:
      "A structured logging library is declared in a dependency manifest (package.json, go.mod, Cargo.toml, pyproject.toml, requirements*.txt, Gemfile, pom.xml, build.gradle): for example pino, winston, bunyan, zap, zerolog, logrus, structlog, loguru, tracing-subscriber or slog. Go's log/slog import also counts. Provider logging counts only with a usage marker, never from a dependency alone: Datadog needs DD_LOGS_INJECTION, a Datadog logs transport (datadog-winston, pino-datadog-transport) or logs_enabled: true in datadog.yaml (dd-trace alone is tracing, and @datadog/browser-* is browser RUM); the Grafana stack needs a Loki client (pino-loki, winston-loki), a Promtail or Loki config, an Alloy loki.write block, or an OpenTelemetry logs exporter; New Relic needs a logs enricher or log forwarding enabled.",
    criteria: [
      "dependency manifest",
      "pino",
      "structlog",
      "slog",
      "zap",
      "DD_LOGS_INJECTION",
      "logs_enabled",
      "Loki",
      "Promtail",
      "OpenTelemetry logs exporter",
      "New Relic",
    ],
    fitToRepo:
      "Choose the idiomatic library for the repo's language (pino for Node, structlog for Python, slog for Go) and route existing log calls through it incrementally. If the team ships logs to Datadog, Grafana Loki or New Relic, configure that route instead.",
    waiver: waiver("structured-logging"),
  },
  "error-tracking": {
    goal: "an error in production is reported with its stack trace without a user having to say so",
    why: "Error tracking surfaces production failures with stack traces and context instead of relying on users to report them.",
    toPass:
      "An error-tracking SDK is declared in a dependency manifest: Sentry (@sentry/*, sentry-sdk, sentry-go, sentry-ruby), Bugsnag, Rollbar, Honeybadger, Airbrake or Raygun; or a sentry.properties, sentry.*.config file or .sentryclirc is committed. Multi-purpose vendors count only with a usage marker: Datadog needs a Datadog dependency plus datadogRum.addError, DD_ERROR_TRACKING, set_exc_info or an error tag on a span (dd-trace alone, or browser RUM init alone, is not error tracking); PostHog needs a PostHog dependency plus exception-capture config (enableExceptionAutocapture, capture_exceptions) or captureException calls (product analytics alone does not count, and PostHog never counts for logging, tracing or metrics); New Relic needs its agent plus noticeError or notice_error calls.",
    criteria: [
      "dependency manifest",
      "Sentry",
      "Bugsnag",
      "Rollbar",
      "sentry.properties",
      "Datadog",
      "datadogRum.addError",
      "PostHog",
      "captureException",
      "New Relic",
      "noticeError",
    ],
    fitToRepo:
      "Pick the provider the team already uses or can adopt with the least setup; wire only the SDK for the repo's runtime and initialise it at the entry point. Sentry, Bugsnag or Rollbar need only the SDK. Datadog (with the APM client plus error tagging) and PostHog (with exception autocapture or captureException) also pass, but only when the team already runs them for errors; do not add either just to satisfy the check.",
    waiver: waiver("error-tracking"),
  },
  "tracing-metrics": {
    goal: "a slowdown or failure in production shows up in measured data",
    why: "Traces and metrics show how the system behaves under real load, so slowdowns and failures are found from data rather than guesses.",
    toPass:
      "A tracing or metrics client is declared in a dependency manifest: OpenTelemetry (opentelemetry*, @opentelemetry/*), prom-client or another Prometheus client, StatsD, Datadog APM or DogStatsD (dd-trace, ddtrace, dd-java-agent; @datadog/browser-* RUM does not count), Micrometer, New Relic, Honeycomb or Elastic APM; or an otel collector, prometheus.yml, Tempo, Mimir, Pyroscope or Alloy (prometheus.remote_write, otelcol.exporter) config is committed; or a Sentry server SDK (@sentry/node, @sentry/bun and the other server packages, sentry-sdk, sentry-go, sentry-ruby, sentry-rails, io.sentry or the sentry crate) is declared and non-test source sends a Sentry metric (count, gauge or distribution). A Sentry SDK with no metric call does not count, and neither do browser or mobile packages such as @sentry/browser or @sentry/react. PostHog never counts.",
    criteria: [
      "dependency manifest",
      "OpenTelemetry",
      "Prometheus",
      "StatsD",
      "collector",
      "dd-trace",
      "Tempo",
      "Pyroscope",
      "Sentry server SDK",
      "count, gauge or distribution",
      "PostHog never counts",
    ],
    fitToRepo:
      "Start with the smallest instrumentation that exports to a backend the team already runs: OpenTelemetry for traces, a Prometheus client for request metrics. A repo that already runs a Sentry server SDK can send Sentry metrics instead.",
    waiver: waiver("tracing-metrics"),
  },
  "staged-canary": {
    goal: "a bad release is caught before it reaches every user",
    why: "Staged or canary rollouts limit the blast radius of a bad release by exposing it to a slice of traffic or a staging environment first.",
    toPass:
      "One of: a rollout resource or progressive-delivery tool in YAML or Terraform (kind: Rollout, Argo Rollouts, Flagger, traffic split); a CI workflow that names both staging and production as deploy targets (an environment: key or a deploy, release or promote command); or deploy-path YAML or Terraform that names both staging and production.",
    criteria: ["Rollout", "Flagger", "staging", "production", "environment:"],
    fitToRepo:
      "Use the smallest mechanism your deploy target supports: a staging job gating the production job in the existing workflow, or a Rollout/Flagger resource if you already run Kubernetes.",
    waiver: waiver("staged-canary"),
  },
};

/** The labelled sections, rendered as markdown for docs and task bodies. */
export function renderGuidance(id: EnvCheckId): string {
  return guidanceDetails(id).join("\n\n");
}

/** The same sections as single-line labelled entries, for the patrol doc's sub-bullets. */
export function guidanceDetails(id: EnvCheckId): string[] {
  const g = ENV_GUIDANCE[id];
  return [
    `**Goal:** ${g.goal}`,
    `**Why:** ${g.why}`,
    `**To pass:** ${g.toPass}`,
    `**Fit to this repo:** ${g.fitToRepo}`,
    ...(MET_CHECK_IDS.includes(id)
      ? [`**Met another way:** ${metAnotherWay(id)}`]
      : []),
    `**Waiver:** ${g.waiver}`,
  ];
}
