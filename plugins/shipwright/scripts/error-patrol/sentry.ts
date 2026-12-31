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

export const NEXT_RE =
  /<[^>]*>;\s*rel="next";\s*results="true";\s*cursor="([^"]+)"/;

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
  const base = deps.baseUrl ?? DEFAULT_SENTRY_BASE_URL;
  const issues: ErrorIssue[] = [];
  let cursor: string | null = null;
  do {
    const url: string =
      `${base}/api/0/organizations/${encodeURIComponent(deps.org)}/issues/?query=${encodeURIComponent("is:unresolved")}` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
    const res: Response = await deps.fetchFn(url, {
      headers: { Authorization: `Bearer ${deps.token}` },
    });
    if (!res.ok)
      throw new Error(`Sentry issues fetch failed: HTTP ${res.status}`);
    const page = (await res.json()) as Array<Record<string, unknown>>;
    for (const raw of page) issues.push(normalizeIssue(raw));
    cursor = NEXT_RE.exec(res.headers.get("Link") ?? "")?.[1] ?? null;
  } while (cursor);
  return issues;
}

export function createSentryProvider(deps: SentryDeps): ErrorProvider {
  const base = deps.baseUrl ?? DEFAULT_SENTRY_BASE_URL;
  const org = encodeURIComponent(deps.org);
  const headers = { Authorization: `Bearer ${deps.token}` };

  async function call(
    path: string,
    what: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const res = await deps.fetchFn(`${base}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`Sentry ${what} failed: HTTP ${res.status}`);
    return res;
  }

  return {
    name: "sentry",
    listUnresolvedIssues: () => fetchUnresolvedIssues(deps),
    async getIssueDetail(issueId): Promise<ErrorIssueDetail> {
      const id = encodeURIComponent(issueId);
      const issue = (await (
        await call(`/api/0/organizations/${org}/issues/${id}/`, "issue fetch")
      ).json()) as Record<string, unknown>;
      const stackTrace = await (
        await call(
          `/api/0/organizations/${org}/issues/${id}/events/latest/`,
          "latest event fetch",
        )
      ).json();
      return { issue: normalizeIssue(issue), stackTrace };
    },
    async listServiceMappingInput(): Promise<ServiceMappingInput[]> {
      const out: ServiceMappingInput[] = [];
      let cursor: string | null = null;
      const slugs: string[] = [];
      do {
        const res: Response = await call(
          `/api/0/organizations/${org}/projects/` +
            (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""),
          "projects fetch",
        );
        for (const p of (await res.json()) as Array<{ slug?: string }>)
          if (p.slug) slugs.push(p.slug);
        cursor = NEXT_RE.exec(res.headers.get("Link") ?? "")?.[1] ?? null;
      } while (cursor);
      for (const slug of slugs) {
        const res = await deps.fetchFn(
          `${base}/api/0/projects/${org}/${encodeURIComponent(slug)}/tags/service/values/`,
          { headers },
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
        `/api/0/organizations/${org}/issues/${encodeURIComponent(issueId)}/`,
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
