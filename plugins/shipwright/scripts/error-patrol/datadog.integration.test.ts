import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { selectProvider } from "./provider.ts";
import { scanRepo } from "./repo-filter.ts";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const env = { DD_API_KEY: "k", DD_APP_KEY: "a" };

describe("datadog provider via the ErrorProvider interface", () => {
  it("is selected from DD_* credentials; Sentry wins when both are set", () => {
    expect(selectProvider(env)?.name).toBe("datadog");
    expect(
      selectProvider({ ...env, SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" })?.name,
    ).toBe("sentry");
    expect(selectProvider({ DD_API_KEY: "k" })).toBeNull();
  });

  it("sends requests to the DD_SITE host", async () => {
    const urls: string[] = [];
    const recordingFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return Response.json({ data: [], included: [] });
    }) as unknown as typeof fetch;
    const p = selectProvider({ ...env, DD_SITE: "datadoghq.eu" }, recordingFetch)!;
    await p.listUnresolvedIssues();
    await p.getIssueDetail("i1");
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u.startsWith("https://api.datadoghq.eu/")).toBe(true);
  });

  const search = fixture("datadog-search-page.json");
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/issues/search")) {
      const state = JSON.parse(String(init?.body)).data.attributes.states[0];
      const keep = new Set(
        search.included
          .filter((i: any) => i.attributes.state === state)
          .map((i: any) => i.id),
      );
      return Response.json({
        data: search.data.filter((d: any) => keep.has(d.id)),
        included: search.included.filter((i: any) => keep.has(i.id)),
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;

  it("lists issues and reports unmapped services instead of guessing", async () => {
    const p = selectProvider({ ...env, DD_SITE: "datadoghq.com" }, fetchFn)!;
    const issues = await p.listUnresolvedIssues();
    expect(issues.map((i) => [i.project, i.count, i.userCount])).toEqual([
      ["orders-api", 82, 4],
      ["billing", 7, 0],
      ["orders-api", 3, 0],
    ]);
    expect(await p.listServiceMappingInput()).toEqual([
      { project: "billing", services: ["billing"] },
      { project: "orders-api", services: ["orders-api"] },
    ]);
    const result = await scanRepo(p, {
      repo: "org/orders",
      projectRepoMap: { "orders-api": "org/orders", billing: null },
      prior: [],
      now: () => 1671620003100,
    });
    // The first issue is a two-hour burst (held); the third has no dates (open).
    expect(result.metrics).toMatchObject({ new: 1, held: 1 });
    expect(result.metrics.unmapped).toBe(1);
    expect(result.findings.map((f) => f.fingerprint)).toEqual([
      "11111111-0000-0000-0000-000000000001",
      "11111111-0000-0000-0000-000000000003",
    ]);
  });

  it("returns the raw issue payload as stackTrace", async () => {
    const body = { data: { id: "i1", attributes: { service: "s" } } };
    const p = selectProvider(env, (async () => Response.json(body)) as unknown as typeof fetch)!;
    const d = await p.getIssueDetail("i1");
    expect(d.issue.project).toBe("s");
    expect(d.stackTrace).toEqual(body);
  });
});
