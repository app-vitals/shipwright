import { describe, expect, it } from "bun:test";
import { SKIP_MESSAGE, selectProvider } from "./provider.ts";

const recorder = () => {
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    return new Response(init?.method === "PUT" ? '{"status":"resolved"}' : "[]");
  }) as unknown as typeof fetch;
  return { urls, fetchFn };
};

describe("selectProvider", () => {
  it("returns null when no credentials are configured", () => {
    expect(selectProvider({})).toBeNull();
    expect(selectProvider({ SENTRY_ORG: "o" })).toBeNull();
    expect(selectProvider({ SENTRY_AUTH_TOKEN: "t" })).toBeNull();
    expect(SKIP_MESSAGE).toContain("Skipping scan.");
  });

  it("selects Sentry when org and token are set, defaulting to sentry.io", async () => {
    const { urls, fetchFn } = recorder();
    const p = selectProvider(
      { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" },
      fetchFn,
    );
    expect(p?.name).toBe("sentry");
    await p?.listUnresolvedIssues();
    expect(urls[0]).toStartWith(
      "https://sentry.io/api/0/organizations/o/issues/",
    );
  });

  it("honors SENTRY_BASE_URL", async () => {
    const { urls, fetchFn } = recorder();
    const p = selectProvider(
      {
        SENTRY_ORG: "o",
        SENTRY_AUTH_TOKEN: "t",
        SENTRY_BASE_URL: "https://glitchtip.example.com",
      },
      fetchFn,
    );
    await p?.listUnresolvedIssues();
    expect(urls[0]).toStartWith("https://glitchtip.example.com/api/0/");
  });

  it("uses the base URL for detail, mapping input and resolve", async () => {
    const { urls, fetchFn } = recorder();
    const p = selectProvider(
      {
        SENTRY_ORG: "o",
        SENTRY_AUTH_TOKEN: "t",
        SENTRY_BASE_URL: "https://s.example",
      },
      fetchFn,
    );
    await p?.getIssueDetail("42").catch(() => {});
    await p?.listServiceMappingInput();
    await p?.resolveIssue("42");
    expect(urls.length).toBeGreaterThanOrEqual(3);
    for (const u of urls) expect(u).toStartWith("https://s.example/api/0/");
  });
});

describe("sentry resolveIssue", () => {
  const make = (status: number, body = '{"status":"resolved"}') => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    const p = selectProvider(
      { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "tok" },
      fetchFn,
    );
    return { calls, p };
  };

  it("PUTs status resolved with the Authorization header", async () => {
    const { calls, p } = make(200);
    await p?.resolveIssue("42");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://sentry.io/api/0/organizations/o/issues/42/",
    );
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(calls[0]?.init?.body).toBe('{"status":"resolved"}');
    const h = calls[0]?.init?.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer tok");
  });

  it("rejects on a 2xx whose body status is not resolved", async () => {
    const { p } = make(200, '{"status":"unresolved"}');
    await expect(
      (async () => p?.resolveIssue("42"))(),
    ).rejects.toThrow("expected \"resolved\"");
  });

  it("rejects on HTTP 500", async () => {
    const { p } = make(500);
    await expect(
      (async () => p?.resolveIssue("42"))(),
    ).rejects.toThrow("HTTP 500");
  });
});

describe("sentry getIssueDetail", () => {
  const base = "https://sentry.io/api/0/organizations/o/issues/42";
  const issueFixture = {
    id: 42,
    shortId: "APP-1",
    title: "TypeError: boom",
    project: { slug: "a" },
  };
  const eventFixture = {
    eventID: "evt-1",
    entries: [{ type: "exception", data: { values: [{ type: "TypeError" }] } }],
  };
  const make = (eventStatus: number) => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url === `${base}/`) return Response.json(issueFixture);
      if (url === `${base}/events/latest/`)
        return eventStatus === 200
          ? Response.json(eventFixture)
          : new Response("{}", { status: eventStatus });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const p = selectProvider({ SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" }, fetchFn);
    return { urls, p };
  };

  it("returns the normalized issue and the latest event as stackTrace", async () => {
    const { urls, p } = make(200);
    const detail = await p?.getIssueDetail("42");
    expect(detail?.issue.id).toBe("42");
    expect(detail?.issue.shortId).toBe("APP-1");
    expect(detail?.issue.project).toBe("a");
    expect(detail?.stackTrace).toEqual(eventFixture);
    expect(urls).toEqual([`${base}/`, `${base}/events/latest/`]);
  });

  it("rejects when the latest event fetch returns HTTP 500", async () => {
    const { p } = make(500);
    await expect((async () => p?.getIssueDetail("42"))()).rejects.toThrow(
      "Sentry latest event fetch failed: HTTP 500",
    );
  });
});

describe("sentry listServiceMappingInput", () => {
  const base = "https://sentry.io";
  const projectsUrl = `${base}/api/0/organizations/o/projects/`;
  const tagUrl = (slug: string) =>
    `${base}/api/0/projects/o/${slug}/tags/service/values/`;

  it("paginates projects and tolerates a 404 on the service tag", async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url === projectsUrl)
        return Response.json([{ slug: "a" }], {
          headers: {
            Link: `<${projectsUrl}?cursor=c1>; rel="next"; results="true"; cursor="c1"`,
          },
        });
      if (url === `${projectsUrl}?cursor=c1`)
        return Response.json([{ slug: "b" }], {
          headers: {
            Link: `<${projectsUrl}?cursor=c2>; rel="next"; results="false"; cursor="c2"`,
          },
        });
      if (url === tagUrl("a")) return Response.json([{ value: "svc" }, {}]);
      if (url === tagUrl("b")) return new Response("{}", { status: 404 });
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    const p = selectProvider({ SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" }, fetchFn);

    const out = await p?.listServiceMappingInput();
    expect(out).toEqual([
      { project: "a", services: ["svc"] },
      { project: "b", services: [] },
    ]);
    expect(urls).toEqual([
      projectsUrl,
      `${projectsUrl}?cursor=c1`,
      tagUrl("a"),
      tagUrl("b"),
    ]);
  });
});
