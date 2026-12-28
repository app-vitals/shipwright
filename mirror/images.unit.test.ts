import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MIRROR_PREFIX,
  backoffMs,
  changedEntries,
  digestDestinationFor,
  copyWithRetry,
  destinationFor,
  isRetryable,
  parseManifest,
  syncAll,
  syncPlan,
} from "./images";

const D = `sha256:${"a".repeat(64)}`;
const entry = { source: "docker.io/library/node", tag: "26-trixie-slim", digest: D };

describe("destinationFor", () => {
  test("keeps the upstream path, including library/", () => {
    expect(destinationFor(entry)).toBe(
      "ghcr.io/app-vitals/mirror/library/node:26-trixie-slim",
    );
    expect(destinationFor({ ...entry, source: "docker.io/oven/bun", tag: "1" })).toBe(
      `${MIRROR_PREFIX}/oven/bun:1`,
    );
  });
  test("rejects sources that are not docker.io-qualified", () => {
    expect(() => destinationFor({ ...entry, source: "oven/bun" })).toThrow();
    expect(() => destinationFor({ ...entry, source: "ghcr.io/x/y" })).toThrow();
  });
});

describe("parseManifest", () => {
  test("accepts a valid manifest", () => {
    expect(parseManifest({ images: [entry] })).toEqual([entry]);
  });
  test("rejects bad shapes, digests and duplicates", () => {
    expect(() => parseManifest({})).toThrow();
    expect(() => parseManifest({ images: [] })).toThrow();
    expect(() => parseManifest({ images: [{ ...entry, digest: "sha256:abc" }] })).toThrow();
    expect(() => parseManifest({ images: [{ ...entry, tag: "" }] })).toThrow();
    expect(() => parseManifest({ images: [{ ...entry, source: "docker.io/a b" }] })).toThrow();
    expect(() => parseManifest({ images: [entry, entry] })).toThrow();
  });
});

describe("mirror/images.json", () => {
  const images = parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "images.json"), "utf8")));
  test("lists every seeded image source", () => {
    // Sources only: tags are bumped by Renovate and must not break this test.
    const sources = new Set(images.map((i) => i.source));
    for (const src of [
      "docker.io/oven/bun",
      "docker.io/library/node",
      "docker.io/library/postgres",
      "docker.io/library/python",
      "docker.io/library/busybox",
      "docker.io/pgvector/pgvector",
      "docker.io/rhysd/actionlint",
      "docker.io/curlimages/curl",
      "docker.io/traefik/whoami",
      "docker.io/onerahmet/openai-whisper-asr-webservice",
      "docker.io/bitnami/postgresql",
      "docker.io/bitnamicharts/postgresql",
    ]) expect(sources.has(src)).toBe(true);
  });
  // renovate.json disables Renovate bumps for this mirror entry; re-pin chart and mirror together by hand.
  test("bitnami/postgresql is seeded at the digest the chart deploys", () => {
    const values = readFileSync(join(import.meta.dir, "..", "charts/shipwright/values.yaml"), "utf8");
    const chartDigest = values.match(/repository: app-vitals\/mirror\/bitnami\/postgresql\n\s*digest: (sha256:[0-9a-f]{64})/)?.[1];
    expect(chartDigest).toBeDefined();
    const pg = images.filter((i) => i.source === "docker.io/bitnami/postgresql").map((i) => i.digest);
    expect(pg).toContain(chartDigest as string);
  });
});

describe("syncAll", () => {
  const D2 = `sha256:${"b".repeat(64)}`;
  const quiet = { sleep: async () => {}, log: () => {}, error: () => {} };
  const fakeCrane = (digestFor: (dest: string) => string, calls: string[][] = []) =>
    async (...args: string[]) => {
      calls.push(args);
      if (args[0] === "digest") return { ok: true, output: `${digestFor(args[1] as string)}\n` };
      return { ok: true, output: "" };
    };

  test("copies source@digest to the mirror destination and verifies it", async () => {
    const calls: string[][] = [];
    const failures = await syncAll([entry], fakeCrane(() => D, calls), quiet);
    expect(failures).toEqual([]);
    const dest = destinationFor(entry);
    expect(calls).toEqual([
      ["copy", `docker.io/library/node@${D}`, dest],
      ["digest", dest],
    ]);
  });
  test("reports a destination digest mismatch as a failure", async () => {
    const failures = await syncAll([entry], fakeCrane(() => D2), quiet);
    expect(failures).toEqual([destinationFor(entry)]);
  });
  test("returns every failure and keeps going past one", async () => {
    const other = { source: "docker.io/oven/bun", tag: "1", digest: D2 };
    const third = { source: "docker.io/library/busybox", tag: "1.36", digest: D };
    const calls: string[][] = [];
    const crane = async (...args: string[]) => {
      calls.push(args);
      if (args[0] === "copy" && args[2]?.includes("oven/bun")) return { ok: false, output: "status code 404" };
      if (args[0] === "digest") return { ok: true, output: args[1]?.includes("busybox") ? D2 : D };
      return { ok: true, output: "" };
    };
    const failures = await syncAll([entry, other, third], crane, quiet);
    expect(failures).toEqual([destinationFor(other), destinationFor(third)]);
    expect(failures.length).toBeGreaterThan(0);
    expect(calls.filter((c) => c[0] === "copy")).toHaveLength(3);
  });
});

describe("retry", () => {
  test("isRetryable matches 429 and 5xx only", () => {
    expect(isRetryable("GET ...: unexpected status code 429 Too Many Requests")).toBe(true);
    expect(isRetryable("received status 503")).toBe(true);
    expect(isRetryable("toomanyrequests: rate limit")).toBe(true);
    expect(isRetryable("unexpected status code 404 Not Found")).toBe(false);
    expect(isRetryable("UNAUTHORIZED")).toBe(false);
  });
  test("backoff grows exponentially and is capped", () => {
    expect(backoffMs(0)).toBe(2000);
    expect(backoffMs(1)).toBe(4000);
    expect(backoffMs(2)).toBe(8000);
    expect(backoffMs(20)).toBe(60000);
  });
  test("retries transient failures then succeeds", async () => {
    let n = 0;
    const sleeps: number[] = [];
    await copyWithRetry(
      async () => {
        if (++n < 3) return { ok: false, output: "status code 429" };
        return { ok: true, output: "" };
      },
      { sleep: async (ms) => void sleeps.push(ms), attempts: 5 },
    );
    expect(n).toBe(3);
    expect(sleeps).toEqual([2000, 4000]);
  });
  test("does not retry permanent failures", async () => {
    let n = 0;
    await expect(
      copyWithRetry(async () => (n++, { ok: false, output: "status code 404" }), {
        sleep: async () => {},
        attempts: 5,
      }),
    ).rejects.toThrow();
    expect(n).toBe(1);
  });
  test("gives up after the attempt budget", async () => {
    let n = 0;
    await expect(
      copyWithRetry(async () => (n++, { ok: false, output: "status code 500" }), {
        sleep: async () => {},
        attempts: 3,
      }),
    ).rejects.toThrow();
    expect(n).toBe(3);
  });
});

describe("PR mode", () => {
  const D2 = `sha256:${"b".repeat(64)}`;
  const other = { source: "docker.io/oven/bun", tag: "1", digest: D };
  test("digestDestinationFor addresses by digest with no tag", () => {
    expect(digestDestinationFor(entry)).toBe(`${MIRROR_PREFIX}/library/node@${D}`);
  });
  test("changedEntries returns only new or digest-changed entries", () => {
    const head = [{ ...entry, digest: D2 }, other, { ...other, tag: "2" }];
    expect(changedEntries([entry, other], head)).toEqual([{ ...entry, digest: D2 }, { ...other, tag: "2" }]);
    expect(changedEntries([entry, other], [entry, other])).toEqual([]);
  });
  test("syncPlan without a head manifest copies every base entry to its live tag", () => {
    expect(syncPlan([entry, other])).toEqual({ entries: [entry, other], digestOnly: false });
  });
  test("syncPlan with a head manifest copies only head's changed entries, by digest", () => {
    const bumped = { ...entry, digest: D2 };
    expect(syncPlan([entry, other], [bumped, other])).toEqual({ entries: [bumped], digestOnly: true });
    // Base and head are not interchangeable: the head digest is what gets copied.
    expect(syncPlan([bumped, other], [entry, other]).entries).toEqual([entry]);
    expect(syncPlan([entry, other], [entry, other])).toEqual({ entries: [], digestOnly: true });
  });
  test("syncAll digestOnly copies to repo@digest and never writes a tag", async () => {
    const calls: string[][] = [];
    const crane = async (...args: string[]) => {
      calls.push(args);
      return { ok: true, output: args[0] === "digest" ? D : "" };
    };
    const failures = await syncAll([entry], crane, { digestOnly: true, log: () => {} });
    expect(failures).toEqual([]);
    expect(calls[0]).toEqual(["copy", `${entry.source}@${D}`, `${MIRROR_PREFIX}/library/node@${D}`]);
    for (const c of calls) expect(c.join(" ")).not.toContain(":26-trixie-slim");
  });
});
