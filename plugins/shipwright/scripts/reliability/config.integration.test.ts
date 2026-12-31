import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectForRepo } from "./collect.ts";
import { loadReliabilityConfig } from "./config.ts";

const dirs: string[] = [];
function repo(yml?: string): string {
  const d = mkdtempSync(join(tmpdir(), "reliability-"));
  dirs.push(d);
  if (yml !== undefined) {
    mkdirSync(join(d, ".shipwright"));
    writeFileSync(join(d, ".shipwright/reliability.yml"), yml);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const noFetch = (async () => {
  throw new Error("no request expected");
}) as unknown as typeof fetch;
const env = { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" };

describe("loadReliabilityConfig", () => {
  it("yields nothing, with no error or request, without the file", async () => {
    const d = repo();
    expect(loadReliabilityConfig(d)).toBeNull();
    expect(await collectForRepo(d, env, noFetch)).toBeNull();
  });

  it("reads watched patterns and optional thresholds", () => {
    expect(loadReliabilityConfig(repo("services: [api-*]\n"))).toEqual({
      services: ["api-*"],
      thresholds: {},
    });
    expect(
      loadReliabilityConfig(
        repo("services: [api]\nthresholds: { error_rate: 0.05 }\n"),
      ),
    ).toEqual({ services: ["api"], thresholds: { error_rate: 0.05 } });
  });

  it("rejects an invalid file, naming fields but no values", () => {
    const d = repo('services: ["a b OR secretvalue"]\nprovider: sentry\n');
    let message = "";
    try {
      loadReliabilityConfig(d);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(".shipwright/reliability.yml");
    expect(message).toContain("services[0]");
    expect(message).toContain("provider");
    expect(message).not.toContain("secretvalue");
  });
});

describe("collectForRepo", () => {
  it("reads the watched services' logs, only from SENTRY_BASE_URL", async () => {
    const urls: string[] = [];
    const fixture = (name: string) =>
      readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return new Response(
        fixture(
          url.includes("/projects/")
            ? "sentry-projects.json"
            : "sentry-logs-page2.json",
        ),
      );
    }) as unknown as typeof fetch;

    const report = await collectForRepo(
      repo("services: [worker-*]\n"),
      { ...env, SENTRY_BASE_URL: "https://sentry.example" },
      fetchFn,
    );

    expect(report?.logs).toEqual({
      provider: "sentry",
      items: [
        {
          service: "worker-images",
          timestamp: "2026-01-02T09:00:00+00:00",
          severity: "fatal",
          message: "worker crashed",
        },
      ],
      truncated: false,
      skipped: [],
    });
    expect(urls).toHaveLength(2);
    for (const url of urls)
      expect(url).toStartWith("https://sentry.example/api/0/organizations/o/");
  });
});
