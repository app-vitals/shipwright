/**
 * Every base image in a Dockerfile or CI workflow comes from the GHCR mirror,
 * digest-pinned to the value recorded in mirror/images.json.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { destinationFor, MIRROR_PREFIX, parseManifest } from "./mirror/images";

const root = import.meta.dir;
const read = (p: string) => readFileSync(join(root, p), "utf8");
const manifest = parseManifest(JSON.parse(read("mirror/images.json")));
const digestByDest = new Map(
  manifest.map((e) => [destinationFor(e), e.digest]),
);

const DOCKERFILES = [
  "admin/Dockerfile",
  "agent/Dockerfile",
  "local/Dockerfile",
  "mcp-server/Dockerfile",
  "metrics/Dockerfile",
  "task-store/Dockerfile",
];

function mirrorRefs(text: string, re: RegExp): string[] {
  return [...text.matchAll(re)].map((m) => m[1] as string);
}

function expectPinnedToManifest(ref: string) {
  const [dest, digest] = ref.split("@");
  expect(ref.startsWith(`${MIRROR_PREFIX}/`)).toBe(true);
  expect(digest).toBeDefined();
  expect(digestByDest.get(dest as string)).toBe(digest as string);
}

describe("Dockerfile base images", () => {
  for (const file of DOCKERFILES) {
    it(`${file} pulls only digest-pinned mirror images`, () => {
      const text = read(file);
      const refs = mirrorRefs(
        text,
        /^FROM\s+(?!scratch|\$\{)(?:--\S+\s+)?(\S+)/gm,
      ).filter((r) => !r.startsWith("ghcr.io/app-vitals/agent"));
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) expectPinnedToManifest(ref);
      expect(text).not.toContain("docker.io");
    });
  }

  it("uses a single shared Bun pin", () => {
    const pins = new Set(
      DOCKERFILES.flatMap((f) =>
        mirrorRefs(read(f), /^FROM\s+(\S*oven\/bun\S*)/gm),
      ),
    );
    expect(pins.size).toBe(1);
  });
});

describe("ci.yml service containers", () => {
  it("pulls postgres from the mirror, digest-pinned", () => {
    const refs = mirrorRefs(
      read(".github/workflows/ci.yml"),
      /^\s+image:\s+(\S+)/gm,
    );
    expect(refs.length).toBeGreaterThanOrEqual(2);
    for (const ref of refs) expectPinnedToManifest(ref);
  });
});
