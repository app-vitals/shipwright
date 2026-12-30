/**
 * plugins/shipwright/scripts/environments-checks.ts
 *
 * The one list of environment checks. The environments scan, its tasks and
 * `.shipwright/suppressions.yml` use the short id (the key); the readiness
 * score and catalogue use `readinessId`. Pure data, no imports.
 */

export const ENV_CHECKS = {
  // strict: the method is the point, so it cannot be met another way.
  lockfile: { readinessId: "dependencies-pinned", strict: true },
  "tool-versions": { readinessId: "tool-versions-pinned", strict: true },
  "preview-environment": { readinessId: "preview-environment", strict: false },
  "structured-logging": { readinessId: "structured-logging", strict: false },
  "error-tracking": { readinessId: "error-tracking-configured", strict: false },
  "tracing-metrics": {
    readinessId: "tracing-metrics-instrumented",
    strict: false,
  },
  "staged-canary": { readinessId: "staged-canary-deploy", strict: false },
} as const satisfies Record<string, { readinessId: string; strict: boolean }>;

export type EnvCheckId = keyof typeof ENV_CHECKS;

export const ENV_CHECK_IDS = Object.keys(ENV_CHECKS) as readonly EnvCheckId[];

export const isEnvCheckId = (id: string): id is EnvCheckId =>
  Object.hasOwn(ENV_CHECKS, id);

/** Checks an entry with `status: met` may name. */
export const MET_CHECK_IDS: readonly EnvCheckId[] = ENV_CHECK_IDS.filter(
  (id) => !ENV_CHECKS[id].strict,
);
