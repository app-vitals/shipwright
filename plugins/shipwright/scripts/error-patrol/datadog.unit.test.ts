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

const page = (n: number, prefix: string, service = "svc") => ({
  data: Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    type: "error_tracking_search_result",
    attributes: { total_count: 1 },
  })),
  included: Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    type: "issue",
    attributes: { service },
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

  it("partitions by service when the catch-all search hits the 100-issue cap", async () => {
    const { calls, p } = make((c) => {
      const a = c.body.data.attributes;
      if (a.states[0] === "ACKNOWLEDGED")
        return Response.json({ data: [], included: [] });
      switch (a.query) {
        case "*":
          return Response.json({
            data: [...page(60, "a").data, ...page(40, "b").data],
            included: [
              ...page(60, "a", "svc-a").included,
              ...page(40, "b", "svc-b").included,
            ],
          });
        case 'service:"svc-a"':
          return Response.json(page(70, "a", "svc-a"));
        case 'service:"svc-b"':
          return Response.json(page(45, "b", "svc-b"));
        case '-service:"svc-a" -service:"svc-b"':
          return Response.json(page(3, "c", "svc-c"));
        default:
          throw new Error(`unexpected query ${a.query}`);
      }
    });
    const issues = await p.listUnresolvedIssues();
    expect(calls.map((c) => c.body.data.attributes.query)).toEqual([
      "*",
      'service:"svc-a"',
      'service:"svc-b"',
      '-service:"svc-a" -service:"svc-b"',
      "*",
    ]);
    for (const c of calls) {
      expect(c.body.data.attributes.from).toBe(NOW - 30 * DAY);
      expect(c.body.data.attributes.to).toBe(NOW);
    }
    expect(issues).toHaveLength(70 + 45 + 3);
  });

  it("splits a capped service's window while the halves find new issues", async () => {
    const { calls, p } = make((c) => {
      const a = c.body.data.attributes;
      if (a.states[0] === "ACKNOWLEDGED")
        return Response.json({ data: [], included: [] });
      if (a.query.startsWith("-service:"))
        return Response.json({ data: [], included: [] });
      if (a.to - a.from === 30 * DAY)
        return Response.json(page(DATADOG_SEARCH_CAP, "w"));
      return Response.json(page(2, `h${a.from}-`));
    });
    const issues = await p.listUnresolvedIssues();
    // OPEN catch-all, service full window + 2 halves, next catch-all, ACK
    expect(calls).toHaveLength(6);
    const mid = NOW - 15 * DAY;
    const win = (i: number) => [
      calls[i]?.body.data.attributes.from,
      calls[i]?.body.data.attributes.to,
    ];
    expect(win(2)).toEqual([NOW - 30 * DAY, mid]);
    expect(win(3)).toEqual([mid, NOW]);
    expect(issues).toHaveLength(DATADOG_SEARCH_CAP + 4);
  });

  it("throws instead of looping when long-lived issues fill every sub-window", async () => {
    const { calls, p } = make(() => {
      if (calls.length > 50) throw new Error("unbounded search");
      return Response.json(page(DATADOG_SEARCH_CAP, "w"));
    });
    const err = await p.listUnresolvedIssues().catch((e: Error) => e);
    expect((err as Error).message).toContain("Datadog issue search truncated");
    expect((err as Error).message).toContain("OPEN");
    // catch-all, service full window, first half (same ids) -> stop
    expect(calls).toHaveLength(3);
  });

  it("throws at the 1h floor when a service window is still capped", async () => {
    const HOUR = 60 * 60 * 1000;
    const { calls, p } = make((c) => {
      if (calls.length > 50) throw new Error("unbounded search");
      const a = c.body.data.attributes;
      // Distinct ids per window so every split looks like progress.
      return Response.json(page(DATADOG_SEARCH_CAP, `${a.from}-${a.to}-`));
    });
    const err = await p.listUnresolvedIssues().catch((e: Error) => e);
    expect((err as Error).message).toContain("Datadog issue search truncated");
    const windows = calls
      .slice(1)
      .map((c) => c.body.data.attributes.to - c.body.data.attributes.from);
    // 30d halves down to <= 1h in 10 splits, then the leaf throws.
    expect(calls.length).toBeLessThanOrEqual(13);
    expect(windows.at(-1) ?? Infinity).toBeLessThanOrEqual(HOUR);
    expect(windows.at(-2) ?? 0).toBeGreaterThan(HOUR);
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

  it("fetches issue detail by encoded id with samples included", async () => {
    const { calls, p } = make(() => Response.json({ data: { id: "a b" } }));
    await p.getIssueDetail("a b");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.datadoghq.eu/api/v2/error-tracking/issues/a%20b?include=samples",
    );
    expect(calls[0]?.init?.method ?? "GET").toBe("GET");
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
