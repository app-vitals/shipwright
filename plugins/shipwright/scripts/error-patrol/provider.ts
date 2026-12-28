/**
 * plugins/shipwright/scripts/error-patrol/provider.ts
 *
 * Error-tracking provider interface for the error-patrol scripts. Sentry is the
 * default implementation (sentry.ts); other backends plug in behind the same
 * interface. Provider selection comes from which credentials are configured: Sentry
 * (SENTRY_ORG + SENTRY_AUTH_TOKEN) wins when both are set, else Datadog
 * (DD_API_KEY + DD_APP_KEY, optional DD_SITE).
 */
import { createDatadogProvider } from "./datadog.ts";
import { createSentryProvider, DEFAULT_SENTRY_BASE_URL } from "./sentry.ts";

export interface ErrorIssue {
  id: string;
  shortId: string;
  title: string;
  culprit: string;
  permalink: string;
  count: number;
  userCount: number;
  firstSeen: string;
  lastSeen: string;
  /** Provider project slug (or service name) the issue belongs to. */
  project: string;
}

export interface ErrorIssueDetail {
  issue: ErrorIssue;
  /** Raw latest-event payload, including the stack trace. */
  stackTrace: unknown;
}

/** Provider project/service identifier the scan maps to an `org/repo`. */
export interface ServiceMappingInput {
  project: string;
  /** Values of the provider's `service` tag for this project, when any. */
  services: string[];
}

export interface ErrorProvider {
  readonly name: string;
  listUnresolvedIssues(): Promise<ErrorIssue[]>;
  getIssueDetail(issueId: string): Promise<ErrorIssueDetail>;
  /** Projects and service tag values the caller maps to repos. */
  listServiceMappingInput(): Promise<ServiceMappingInput[]>;
  resolveIssue(issueId: string): Promise<void>;
}

export const SKIP_MESSAGE =
  "error-scan requires SENTRY_ORG and SENTRY_AUTH_TOKEN, or DD_API_KEY and DD_APP_KEY, to be set in the environment. Skipping scan.";

type Env = Record<string, string | undefined>;

/** Returns the provider for the configured credentials, or null when none are set. */
export function selectProvider(
  env: Env,
  fetchFn: typeof fetch = fetch,
): ErrorProvider | null {
  const org = env.SENTRY_ORG;
  const token = env.SENTRY_AUTH_TOKEN;
  if (org && token) {
    return createSentryProvider({
      fetchFn,
      org,
      token,
      baseUrl: env.SENTRY_BASE_URL || DEFAULT_SENTRY_BASE_URL,
    });
  }
  if (env.DD_API_KEY && env.DD_APP_KEY) {
    return createDatadogProvider({
      fetchFn,
      apiKey: env.DD_API_KEY,
      appKey: env.DD_APP_KEY,
      site: env.DD_SITE,
    });
  }
  return null;
}
