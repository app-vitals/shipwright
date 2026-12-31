import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createSentryLogProvider } from "./sentry-logs.ts";

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

const link = (cursor: string, more: boolean) =>
  `<https://sentry.example/x?cursor=${cursor}>; rel="next"; results="${more}"; cursor="${cursor}"`;

function recorded(opts: { endless?: boolean; status?: number } = {}): {
  fetchFn: typeof fetch;
  calls: { url: URL; auth: string | null }[];
} {
  const calls: { url: URL; auth: string | null }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
    if (opts.status)
      return new Response("denied secret-token", { status: opts.status });
    if (url.pathname.endsWith("/projects/"))
      return new Response(fixture("sentry-projects.json"));
    const second = url.searchParams.get("cursor") === "0:100:0";
    return new Response(
      fixture(second ? "sentry-logs-page2.json" : "sentry-logs-page1.json"),
      {
        headers: {
          Link: link("0:100:0", opts.endless === true || !second),
        },
      },
    );
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const provider = (fetchFn: typeof fetch) =>
  createSentryLogProvider({
    fetchFn,
    org: "acme",
    token: "secret-token",
    baseUrl: "https://sentry.example",
  });

describe("sentry log provider", () => {
  it("returns entries for watched services only, across pages", async () => {
    const { fetchFn } = recorded();
    const result = await provider(fetchFn).read({
      services: ["storefront-*", "worker-*"],
    });
    expect(result.truncated).toBe(false);
    expect(result.items.map((e) => [e.service, e.message])).toEqual([
      ["storefront-api", "payment intent failed"],
      ["worker-mailer", "queue depth high"],
      // Its `service` ("web") is not watched, but its project is.
      ["storefront-api", "slow response"],
      ["worker-images", "worker crashed"],
    ]);
    expect(result.items[0]).toEqual({
      service: "storefront-api",
      timestamp: "2026-01-02T10:00:00+00:00",
      severity: "error",
      message: "payment intent failed",
      traceId: "aaaabbbbccccddddeeeeffff00001111",
    });
    expect(result.items[3]?.traceId).toBeUndefined();
  });

  it("queries the logs dataset, narrowed to watched names, with a bearer token", async () => {
    const { fetchFn, calls } = recorded();
    await provider(fetchFn).read({ services: ["storefront-*", "worker-*"] });
    const logs = calls.filter((c) => c.url.pathname.endsWith("/events/"));
    expect(logs).toHaveLength(2);
    const q = logs[0]?.url.searchParams;
    expect(logs[0]?.url.pathname).toBe("/api/0/organizations/acme/events/");
    expect(q?.get("dataset")).toBe("logs");
    expect(q?.getAll("field")).toEqual([
      "timestamp",
      "severity",
      "message",
      "trace",
      "project",
      "service",
    ]);
    expect(q?.get("statsPeriod")).toBe("24h");
    expect(q?.get("project")).toBe("-1");
    expect(q?.get("sort")).toBe("-timestamp");
    expect(q?.get("query")).toBe(
      "(service:storefront-* OR service:worker-* OR project:storefront-api) severity:[error,fatal,ERROR,FATAL,Error,Fatal]",
    );
    expect(logs[1]?.url.searchParams.get("cursor")).toBe("0:100:0");
    for (const c of calls) {
      expect(c.auth).toBe("Bearer secret-token");
      expect(c.url.href).not.toContain("secret-token");
    }
  });

  it("stops after a bounded number of pages and says so", async () => {
    const { fetchFn, calls } = recorded({ endless: true });
    const result = await provider(fetchFn).read({ services: ["worker-*"] });
    expect(result.truncated).toBe(true);
    expect(
      calls.filter((c) => c.url.pathname.endsWith("/events/")),
    ).toHaveLength(10);
  });

  it("reads one page of any severity when there are no errors", async () => {
    const queries: string[] = [];
    const { fetchFn: all } = recorded({ endless: true });
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/events/")) return all(input, init);
      const query = url.searchParams.get("query") ?? "";
      queries.push(query);
      return query.includes("severity:")
        ? new Response(JSON.stringify({ data: [] }))
        : all(input, init);
    }) as unknown as typeof fetch;
    const result = await provider(fetchFn).read({ services: ["worker-*"] });
    expect(queries).toEqual([
      "(service:worker-*) severity:[error,fatal,ERROR,FATAL,Error,Fatal]",
      "service:worker-*",
    ]);
    expect(result.items.map((e) => e.severity)).toEqual(["warn"]);
    expect(result.truncated).toBe(false);
  });

  it("fails with the status only", async () => {
    const { fetchFn } = recorded({ status: 403 });
    const error = await provider(fetchFn)
      .read({ services: ["worker-*"] })
      .catch((e: Error) => e);
    expect((error as Error).message).toBe(
      "Sentry projects fetch failed: HTTP 403",
    );
  });

  it("makes no request when nothing is watched", async () => {
    const { fetchFn, calls } = recorded();
    expect(await provider(fetchFn).read({ services: [] })).toEqual({
      items: [],
      truncated: false,
    });
    expect(calls).toEqual([]);
  });
});
