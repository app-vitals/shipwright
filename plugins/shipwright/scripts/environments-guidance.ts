/**
 * plugins/shipwright/scripts/environments-guidance.ts
 *
 * One guidance table for the environments patrol, keyed by check id. Each entry
 * explains why the check exists, exactly what the detector in
 * readiness-detectors.ts accepts, how to pick the smallest fit for the repo, and
 * how to waive the check. Rendered into every finding's doc entry and planned
 * task so a reader never has to open the detector to learn how to pass.
 *
 * `toPass` is written from the detector. `criteria` lists the keywords that
 * text must keep stating; a unit test checks them against the text and the
 * detector so the two cannot drift apart silently.
 */

import type { EnvCheckId } from "./environments-scan.ts";

export interface CheckGuidance {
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

const WAIVER =
  'If this check does not apply to this repo, waive it in docs/patrols/environments-waivers.json: {"waivers":[{"check":"<check-id>","reason":"<why>"}]}. Waived checks create no finding or task.';

const waiver = (id: EnvCheckId) => WAIVER.replace("<check-id>", id);

export const ENV_GUIDANCE: Readonly<Record<EnvCheckId, CheckGuidance>> = {
  lockfile: {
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
    why: "A preview environment lets every PR's source run as a whole stack and be tested before merge, so integration breakage shows up in the PR rather than after it.",
    toPass:
      "Two parts, both required. (1) A bring-up entry point that starts the stack from the checked-out source: a compose file (docker-compose*.yml, compose.yml), Tiltfile or skaffold.yaml, a preview/ directory, or a preview, up or stack target in a Makefile, Taskfile or package.json scripts. (2) One CI workflow that runs that entry point (docker compose up, tilt ci, skaffold run, or make/task/npm run preview|up|stack) and also runs the smoke or e2e layer (e2e, smoke, playwright or cypress).",
    criteria: ["bring-up", "compose", "preview", "CI workflow", "smoke", "e2e"],
    fitToRepo:
      "Choose the smallest setup that brings this repo's stack up from the PR's source: a compose file or a task target, plus a CI workflow that runs it and then the smoke or e2e tests. Any shape that does this passes; do not copy another project's setup.",
    waiver: waiver("preview-environment"),
  },
  "structured-logging": {
    why: "Structured logs can be queried and alerted on by field, which makes production behaviour debuggable by people and agents.",
    toPass:
      "A structured logging library is declared in a dependency manifest (package.json, go.mod, Cargo.toml, pyproject.toml, requirements*.txt, Gemfile, pom.xml, build.gradle): for example pino, winston, bunyan, zap, zerolog, logrus, structlog, loguru, tracing-subscriber or slog. Go's log/slog import also counts.",
    criteria: ["dependency manifest", "pino", "structlog", "slog", "zap"],
    fitToRepo:
      "Choose the idiomatic library for the repo's language (pino for Node, structlog for Python, slog for Go) and route existing log calls through it incrementally.",
    waiver: waiver("structured-logging"),
  },
  "error-tracking": {
    why: "Error tracking surfaces production failures with stack traces and context instead of relying on users to report them.",
    toPass:
      "An error-tracking SDK is declared in a dependency manifest: Sentry (@sentry/*, sentry-sdk, sentry-go, sentry-ruby), Bugsnag, Rollbar, Honeybadger, Airbrake or Raygun; or a sentry.properties, sentry.*.config file or .sentryclirc is committed.",
    criteria: [
      "dependency manifest",
      "Sentry",
      "Bugsnag",
      "Rollbar",
      "sentry.properties",
    ],
    fitToRepo:
      "Pick the provider the team already uses or can adopt with the least setup; wire only the SDK for the repo's runtime and initialise it at the entry point.",
    waiver: waiver("error-tracking"),
  },
  "tracing-metrics": {
    why: "Traces and metrics show how the system behaves under real load, so slowdowns and failures are found from data rather than guesses.",
    toPass:
      "A tracing or metrics client is declared in a dependency manifest: OpenTelemetry (opentelemetry*, @opentelemetry/*), prom-client or another Prometheus client, StatsD, Datadog (dd-trace), Micrometer, New Relic, Honeycomb or Elastic APM; or an otel collector or prometheus.yml config is committed.",
    criteria: [
      "dependency manifest",
      "OpenTelemetry",
      "Prometheus",
      "StatsD",
      "collector",
    ],
    fitToRepo:
      "Start with the smallest instrumentation that exports to a backend the team already runs: OpenTelemetry for traces, a Prometheus client for request metrics.",
    waiver: waiver("tracing-metrics"),
  },
  "staged-canary": {
    why: "Staged or canary rollouts limit the blast radius of a bad release by exposing it to a slice of traffic or a staging environment first.",
    toPass:
      "One of: a rollout resource or progressive-delivery tool in YAML or Terraform (kind: Rollout, Argo Rollouts, Flagger, traffic split); a CI workflow that names both staging and production as deploy targets (an environment: key or a deploy, release or promote command); or deploy-path YAML or Terraform that names both staging and production.",
    criteria: ["Rollout", "Flagger", "staging", "production", "environment:"],
    fitToRepo:
      "Use the smallest mechanism your deploy target supports: a staging job gating the production job in the existing workflow, or a Rollout/Flagger resource if you already run Kubernetes.",
    waiver: waiver("staged-canary"),
  },
};

/** The four labelled sections, rendered as markdown for docs and task bodies. */
export function renderGuidance(id: EnvCheckId): string {
  return guidanceDetails(id).join("\n\n");
}

/** The same four sections as single-line labelled entries, for the patrol doc's sub-bullets. */
export function guidanceDetails(id: EnvCheckId): string[] {
  const g = ENV_GUIDANCE[id];
  return [
    `**Why:** ${g.why}`,
    `**To pass:** ${g.toPass}`,
    `**Fit to this repo:** ${g.fitToRepo}`,
    `**Waiver:** ${g.waiver}`,
  ];
}
