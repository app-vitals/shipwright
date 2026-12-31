/**
 * plugins/shipwright/scripts/error-patrol/sentry.ts
 *
 * Sentry implementation of ErrorProvider. Also serves GlitchTip and self-hosted
 * Sentry via `baseUrl` (SENTRY_BASE_URL). Never logs or returns the auth token.
 */
import type {
  ErrorIssue,
  ErrorIssueDetail,
  ErrorProvider,
  ServiceMappingInput,
} from "./provider.ts";

export const DEFAULT_SENTRY_BASE_URL = "https://sentry.io";

export interface SentryDeps {
  fetchFn: typeof fetch;
  org: string;
  token: string;
  /** Defaults to https://sentry.io */
  baseUrl?: string;
}

export type SentryIssue = ErrorIssue;

const NEXT_RE = /<[^>]*>;\s*rel="next";\s*results="true";\s*cursor="([^"]+)"/;

/**
 * The one place that attaches the Sentry token. Paths are relative to `/api/0`.
 * `fail` builds the error for a non-2xx response; its message holds the status
 * only, never the token or the response body.
 */
export function createSentryClient(
  deps: SentryDeps,
  fail: (message: string) => Error = (message) => new Error(message),
) {
  const base = deps.baseUrl ?? DEFAULT_SENTRY_BASE_URL;
  const org = encodeURIComponent(deps.org);
  const orgPath = `/organizations/${org}`;

  /** Returns the response whatever its status. */
  function send(path: string, init: RequestInit = {}): Promise<Response> {
    return deps.fetchFn(`${base}/api/0${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${deps.token}`,
      },
    });
  }

  async function call(
    path: string,
    what: string,
    init?: RequestInit,
  ): Promise<Response> {
    const res = await send(path, init);
    if (!res.ok) throw fail(`Sentry ${what} failed: HTTP ${res.status}`);
    return res;
  }

  /** Follows the `Link` cursor; true when `maxPages` cut the read short. */
  async function eachPage(
    path: string,
    what: string,
    onPage: (body: unknown) => void,
    query = new URLSearchParams(),
    maxPages = Number.POSITIVE_INFINITY,
  ): Promise<boolean> {
    const params = new URLSearchParams(query);
    for (let page = 0; page < maxPages; page++) {
      const search = params.toString();
      const res = await call(search ? `${path}?${search}` : path, what);
      onPage(await res.json());
      const cursor = NEXT_RE.exec(res.headers.get("Link") ?? "")?.[1];
      if (!cursor) return false;
      params.set("cursor", cursor);
    }
    return true;
  }

  async function listProjectSlugs(
    maxPages?: number,
  ): Promise<{ slugs: string[]; truncated: boolean }> {
    const slugs: string[] = [];
    const truncated = await eachPage(
      `${orgPath}/projects/`,
      "projects fetch",
      (body) => {
        for (const p of body as Array<{ slug?: string }>)
          if (p.slug) slugs.push(p.slug);
      },
      undefined,
      maxPages,
    );
    return { slugs, truncated };
  }

  return { org, orgPath, send, call, eachPage, listProjectSlugs };
}

function normalizeIssue(raw: Record<string, unknown>): ErrorIssue {
  const project = raw.project as { slug?: string } | undefined;
  return {
    id: String(raw.id),
    shortId: String(raw.shortId ?? ""),
    title: String(raw.title ?? ""),
    culprit: String(raw.culprit ?? ""),
    permalink: String(raw.permalink ?? ""),
    count: Number(raw.count ?? 0),
    userCount: Number(raw.userCount ?? 0),
    firstSeen: String(raw.firstSeen ?? ""),
    lastSeen: String(raw.lastSeen ?? ""),
    project: project?.slug ?? "",
  };
}

export async function fetchUnresolvedIssues(
  deps: SentryDeps,
): Promise<ErrorIssue[]> {
  const { orgPath, eachPage } = createSentryClient(deps);
  const issues: ErrorIssue[] = [];
  await eachPage(
    `${orgPath}/issues/`,
    "issues fetch",
    (body) => {
      for (const raw of body as Array<Record<string, unknown>>)
        issues.push(normalizeIssue(raw));
    },
    new URLSearchParams({ query: "is:unresolved" }),
  );
  return issues;
}

export function createSentryProvider(deps: SentryDeps): ErrorProvider {
  const { org, orgPath, send, call, listProjectSlugs } =
    createSentryClient(deps);

  return {
    name: "sentry",
    listUnresolvedIssues: () => fetchUnresolvedIssues(deps),
    async getIssueDetail(issueId): Promise<ErrorIssueDetail> {
      const id = encodeURIComponent(issueId);
      const issue = (await (
        await call(`${orgPath}/issues/${id}/`, "issue fetch")
      ).json()) as Record<string, unknown>;
      const stackTrace = await (
        await call(
          `${orgPath}/issues/${id}/events/latest/`,
          "latest event fetch",
        )
      ).json();
      return { issue: normalizeIssue(issue), stackTrace };
    },
    async listServiceMappingInput(): Promise<ServiceMappingInput[]> {
      const out: ServiceMappingInput[] = [];
      const { slugs } = await listProjectSlugs();
      for (const slug of slugs) {
        const res = await send(
          `/projects/${org}/${encodeURIComponent(slug)}/tags/service/values/`,
        );
        // 404 or empty is valid: the project has no `service` tag.
        const values = res.ok
          ? ((await res.json()) as Array<{ value?: string }>)
          : [];
        out.push({
          project: slug,
          services: values.flatMap((v) => (v.value ? [v.value] : [])),
        });
      }
      return out;
    },
    async resolveIssue(issueId): Promise<void> {
      const res = await call(
        `${orgPath}/issues/${encodeURIComponent(issueId)}/`,
        "issue resolve",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved" }),
        },
      );
      const body = (await res.json().catch(() => null)) as {
        status?: string;
      } | null;
      if (body?.status !== "resolved")
        throw new Error(
          `Sentry issue resolve failed: response status was ${JSON.stringify(body?.status ?? null)}, expected "resolved"`,
        );
    },
  };
}
