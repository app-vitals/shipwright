/**
 * mcp-server/src/config.ts
 *
 * Pure upstream configuration loader. Reads the task-store and metrics URLs
 * and credentials from an env-like record. Error messages name variables only —
 * never their values.
 */

export const REQUIRED_UPSTREAM_VARS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_METRICS_URL",
  "SHIPWRIGHT_METRICS_API_KEY",
] as const;

export interface UpstreamEndpoint {
  baseUrl: string;
  token: string;
}

export interface UpstreamConfig {
  taskStore: UpstreamEndpoint;
  metrics: UpstreamEndpoint;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(
  env: Record<string, string | undefined>,
): UpstreamConfig {
  const get = (name: string) => env[name]?.trim() || undefined;

  const missing = REQUIRED_UPSTREAM_VARS.filter((n) => !get(n));
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required upstream configuration: ${missing.join(", ")} must be set.`,
    );
  }

  for (const name of [
    "SHIPWRIGHT_TASK_STORE_URL",
    "SHIPWRIGHT_METRICS_URL",
  ] as const) {
    if (!URL.canParse(get(name) as string)) {
      throw new ConfigError(`${name} must be a valid absolute URL.`);
    }
  }

  return {
    taskStore: {
      baseUrl: get("SHIPWRIGHT_TASK_STORE_URL") as string,
      token: get("SHIPWRIGHT_TASK_STORE_TOKEN") as string,
    },
    metrics: {
      baseUrl: get("SHIPWRIGHT_METRICS_URL") as string,
      token: get("SHIPWRIGHT_METRICS_API_KEY") as string,
    },
  };
}
