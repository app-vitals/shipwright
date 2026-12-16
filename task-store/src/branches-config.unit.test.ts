/**
 * task-store/src/branches-config.unit.test.ts
 *
 * Unit tests for the per-repo `.shipwright/branches.json` loader. File reads
 * are injected; no real I/O.
 */

import { describe, expect, it } from "bun:test";
import {
  BRANCHES_CONFIG_PATH,
  createUnbundledLookup,
  parseBranchesConfig,
} from "./branches-config.ts";

describe("parseBranchesConfig", () => {
  it("returns the listed branches", () => {
    const warns: string[] = [];
    const set = parseBranchesConfig(
      JSON.stringify({ unbundled: ["a", "b"] }),
      (m) => warns.push(m),
    );
    expect([...set].sort()).toEqual(["a", "b"]);
    expect(warns).toEqual([]);
  });

  it("treats an empty list or missing key as no unbundled branches", () => {
    expect(parseBranchesConfig('{"unbundled":[]}', () => {}).size).toBe(0);
    expect(parseBranchesConfig("{}", () => {}).size).toBe(0);
  });

  for (const [name, content] of [
    ["invalid JSON", "{nope"],
    ["a non-object root", "[]"],
    ["a non-array unbundled", '{"unbundled":"main"}'],
    ["a non-string entry", '{"unbundled":["a",1]}'],
    ["an empty-string entry", '{"unbundled":[""]}'],
  ] as const) {
    it(`ignores the whole file with a warning for ${name}`, () => {
      const warns: string[] = [];
      const set = parseBranchesConfig(content, (m) => warns.push(m));
      expect(set.size).toBe(0);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(BRANCHES_CONFIG_PATH);
    });
  }
});

describe("createUnbundledLookup", () => {
  const files: Record<string, string> = {
    "/cfg/org/repo/.shipwright/branches.json": '{"unbundled":["rel"]}',
    "/cfg/org/bad/.shipwright/branches.json": "{nope",
  };
  const readFile = (p: string): string | null => files[p] ?? null;

  it("is always false when no root directory is configured", () => {
    const lookup = createUnbundledLookup({ rootDir: undefined, readFile });
    expect(lookup("org/repo", "rel")).toBe(false);
  });

  it("matches only the listed branch of the owning repo", () => {
    const lookup = createUnbundledLookup({ rootDir: "/cfg", readFile });
    expect(lookup("org/repo", "rel")).toBe(true);
    expect(lookup("org/repo", "other")).toBe(false);
    expect(lookup("org/other", "rel")).toBe(false);
  });

  it("is false for missing repo/branch and for a missing file", () => {
    const lookup = createUnbundledLookup({ rootDir: "/cfg", readFile });
    expect(lookup(null, "rel")).toBe(false);
    expect(lookup("org/repo", null)).toBe(false);
    expect(lookup("org/none", "rel")).toBe(false);
  });

  it("does not crash on a malformed file and warns", () => {
    const warns: string[] = [];
    const lookup = createUnbundledLookup({
      rootDir: "/cfg",
      readFile,
      warn: (m) => warns.push(m),
    });
    expect(lookup("org/bad", "rel")).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("org/bad");
  });

  it("does not crash when reading throws", () => {
    const lookup = createUnbundledLookup({
      rootDir: "/cfg",
      readFile: () => {
        throw new Error("EACCES");
      },
      warn: () => {},
    });
    expect(lookup("org/repo", "rel")).toBe(false);
  });

  it("rejects repo names that would escape the root", () => {
    const lookup = createUnbundledLookup({ rootDir: "/cfg", readFile });
    expect(lookup("../etc/passwd", "rel")).toBe(false);
  });

  it("caches per repo until the TTL elapses", () => {
    let reads = 0;
    let t = 0;
    const lookup = createUnbundledLookup({
      rootDir: "/cfg",
      readFile: (p) => {
        reads++;
        return readFile(p);
      },
      now: () => t,
      ttlMs: 1000,
    });
    lookup("org/repo", "rel");
    lookup("org/repo", "rel");
    expect(reads).toBe(1);
    t = 1001;
    lookup("org/repo", "rel");
    expect(reads).toBe(2);
  });
});
