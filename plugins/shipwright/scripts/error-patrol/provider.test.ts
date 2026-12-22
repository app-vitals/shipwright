import { describe, expect, it } from "bun:test";
import { SKIP_MESSAGE, selectProvider } from "./provider.ts";

const recorder = () => {
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response("[]");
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
