import { describe, expect, it } from "bun:test";
import {
  createDatadogProvider,
  DATADOG_SEARCH_CAP,
  normalizeIssue,
  normalizeSite,
} from "./datadog.ts";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

type Call = { url: string; init?: RequestInit; body?: any };
const make = (respond: (c: Call) => Response) => {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = {
      url: String(input),
      init,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    return respond(c);
  }) as unknown as typeof fetch;
  const p = createDatadogProvider({
    fetchFn,
    apiKey: "API-SECRET",
    appKey: "APP-SECRET",
    site: "datadoghq.eu",
    now: () => NOW,
  });
  return { calls, p };
};

const page = (n: number, prefix: string) => ({
  data: Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    type: "error_tracking_search_result",
    attributes: { total_count: 1 },
  })),
  included: Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    type: "issue",
    attributes: { service: "svc" },
  })),
});

describe("normalizeSite", () => {
  it("defaults, strips api./app. and rejects non-hostnames", () => {
    expect(normalizeSite(undefined)).toBe("datadoghq.com");
    expect(normalizeSite("api.datadoghq.eu")).toBe("datadoghq.eu");
    expect(() => normalizeSite("evil.com/path")).toThrow("Invalid DD_SITE");
    expect(() => normalizeSite("a.com@b.com")).toThrow("Invalid DD_SITE");
  });
});

describe("normalizeIssue", () => {
  it("maps attributes and tolerates missing fields", () => {
    const i = normalizeIssue(
      {
        id: "x y",
        attributes: {
          error_type: "E",
          error_message: "m",
          service: "s",
          first_seen: 0,
        },
      },
      "https://app.d.com",
      { count: 5 },
    );
    expect(i.title).toBe("E: m");
    expect(i.project).toBe("s");
    expect(i.count).toBe(5);
    expect(i.userCount).toBe(0);
    expect(i.firstSeen).toBe("1970-01-01T00:00:00.000Z");
    expect(i.lastSeen).toBe("");
    expect(i.permalink).toBe("https://app.d.com/error-tracking/issue/x%20y");
    expect(normalizeIssue({ id: "1" }, "https://a").project).toBe("");
  });
});

describe("datadog request building and state mapping", () => {
  it("searches OPEN and ACKNOWLEDGED separately with persona and key headers", async () => {
    const { calls, p } = make(() => Response.json({ data: [], included: [] }));
    await p.listUnresolvedIssues();
    expect(calls.map((c) => c.body.data.attributes.states)).toEqual([
      ["OPEN"],
      ["ACKNOWLEDGED"],
    ]);
    const c = calls[0]!;
    expect(c.url).toBe(
      "https://api.datadoghq.eu/api/v2/error-tracking/issues/search?include=issue",
    );
    expect(c.init?.method).toBe("POST");
    expect(c.body.data.type).toBe("search_request");
    expect(c.body.data.attributes.persona).toBe("ALL");
    expect(c.body.data.attributes.to).toBe(NOW);
    expect(c.body.data.attributes.from).toBe(NOW - 30 * DAY);
    const h = c.init?.headers as Record<string, string>;
    expect(h["DD-API-KEY"]).toBe("API-SECRET");
    expect(h["DD-APPLICATION-KEY"]).toBe("APP-SECRET");
  });

  it("splits the window when a state hits the 100-issue cap", async () => {
    const { calls, p } = make((c) => {
      const a = c.body.data.attributes;
      if (a.states[0] === "ACKNOWLEDGED")
        return Response.json({ data: [], included: [] });
      if (a.to - a.from === 30 * DAY) return Response.json(page(DATADOG_SEARCH_CAP, "w"));
      return Response.json(page(2, `h${a.from}-`));
    });
    const issues = await p.listUnresolvedIssues();
    expect(calls).toHaveLength(4); // OPEN full + 2 halves, ACK full
    const open = calls.slice(0, 3).map((c) => [c.body.data.attributes.from, c.body.data.attributes.to]);
    const mid = NOW - 15 * DAY;
    expect(open[1]).toEqual([NOW - 30 * DAY, mid]);
    expect(open[2]).toEqual([mid, NOW]);
    expect(issues).toHaveLength(4);
  });

  it("dedupes issues across windows and skips results without an issue", async () => {
    const { p } = make((c) =>
      c.body.data.attributes.states[0] === "OPEN"
        ? Response.json({
            data: [
              { id: "a", type: "t", attributes: {} },
              { id: "orphan", type: "t", attributes: {} },
            ],
            included: [{ id: "a", type: "issue", attributes: { service: "s" } }],
          })
        : Response.json({
            data: [{ id: "a", type: "t", attributes: {} }],
            included: [{ id: "a", type: "issue", attributes: { service: "s" } }],
          }),
    );
    expect((await p.listUnresolvedIssues()).map((i) => i.id)).toEqual(["a"]);
  });

  it("resolves with a RESOLVED state PUT", async () => {
    const { calls, p } = make(() => Response.json({}));
    await p.resolveIssue("abc");
    expect(calls[0]?.url).toBe(
      "https://api.datadoghq.eu/api/v2/error-tracking/issues/abc/state",
    );
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(calls[0]?.body).toEqual({
      data: {
        id: "abc",
        type: "error_tracking_issue",
        attributes: { state: "RESOLVED" },
      },
    });
  });

  it("errors carry the HTTP status but never the keys", async () => {
    const { p } = make(() => new Response("API-SECRET APP-SECRET", { status: 403 }));
    const err = await p.resolveIssue("abc").catch((e: Error) => e);
    expect((err as Error).message).toBe("Datadog issue resolve failed: HTTP 403");
    expect((err as Error).message).not.toContain("SECRET");
  });
});
