import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

const ymlFiles = [
  ...readdirSync(join(ROOT, ".github/workflows"))
    .filter((f) => f.endsWith(".yml"))
    .map((f) => `.github/workflows/${f}`),
  ".github/actions/preview-env/action.yml",
];

const dockerfiles = readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("."))
  .map((d) => `${d.name}/Dockerfile`)
  .filter((p) => {
    try {
      read(p);
      return true;
    } catch {
      return false;
    }
  });

const workflowVersions = ymlFiles.flatMap((f) =>
  [...read(f).matchAll(/bun-version:\s*"?([^"\s]+)"?/g)].map((m) => ({
    file: f,
    version: m[1],
  })),
);

const imageRefs = dockerfiles.flatMap((f) =>
  [...read(f).matchAll(/oven\/bun:(\S+?)@(sha256:[0-9a-f]{64})/g)].map((m) => ({
    file: f,
    tag: m[1],
    digest: m[2],
  })),
);

describe("single bun pin", () => {
  test("every workflow bun-version is one exact version, never floating", () => {
    expect(workflowVersions.length).toBeGreaterThan(0);
    for (const { version } of workflowVersions) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(new Set(workflowVersions.map((v) => v.version)).size).toBe(1);
  });

  test("every setup-bun use sets a bun-version (none float on latest)", () => {
    const perFile = ymlFiles.map((f) => {
      const text = read(f);
      return {
        file: f,
        uses: [...text.matchAll(/uses:\s*oven-sh\/setup-bun@/g)].length,
        pins: [...text.matchAll(/^\s*bun-version:/gm)].length,
      };
    });
    expect(perFile.some((p) => p.uses > 0)).toBe(true);
    for (const p of perFile) {
      expect({ file: p.file, pins: p.pins }).toEqual({
        file: p.file,
        pins: p.uses,
      });
    }
  });

  test("every Dockerfile bun stage uses the same mirrored slim tag and digest", () => {
    expect(imageRefs.length).toBeGreaterThan(0);
    expect(new Set(imageRefs.map((r) => `${r.tag}@${r.digest}`)).size).toBe(1);
  });

  test("workflow pin matches the Dockerfile tag and the mirror digest", () => {
    const pin = workflowVersions[0].version;
    const { tag, digest } = imageRefs[0];
    expect(tag).toBe(`${pin}-slim`);
    const mirror = JSON.parse(read("mirror/images.json"));
    const entries: { source: string; tag: string; digest: string }[] =
      Array.isArray(mirror) ? mirror : (mirror.images ?? []);
    const hit = entries.find(
      (e) => e.source === "docker.io/oven/bun" && e.tag === tag,
    );
    expect(hit?.digest).toBe(digest);
  });
});
