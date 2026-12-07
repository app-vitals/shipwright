/**
 * Content guard for .github/workflows/image-scan.yml: the scheduled Grype scan
 * follows plugins/shipwright/references/image-scan-workflow-template.md (the
 * contract security-scan reads), covers every image release.yml publishes, and
 * adds no secrets or variables beyond what the publish workflow already uses.
 *
 * Lives at the repo root (not under .github/) because `bun test` never walks
 * dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const text = read(".github/workflows/image-scan.yml");
const release = read(".github/workflows/release.yml");
const wf = Bun.YAML.parse(text) as {
  on: { schedule?: unknown[]; workflow_dispatch?: unknown };
  permissions?: Record<string, string>;
  jobs: Record<string, { steps: { name?: string; uses?: string; with?: Record<string, string>; run?: string; if?: string }[] }>;
};
const steps = wf.jobs["image-scan"].steps;

describe("image-scan.yml", () => {
  it("is scheduled and manually dispatchable", () => {
    expect(wf.on.schedule?.length).toBeGreaterThan(0);
    expect("workflow_dispatch" in wf.on).toBe(true);
  });

  it("runs the scheduled scan daily", () => {
    expect(text).toMatch(/cron: "0 5 \* \* \*"/);
  });

  it("uses least-privilege permissions", () => {
    expect(wf.permissions).toEqual({ contents: "read", packages: "read" });
  });

  it("pins every action to a commit SHA", () => {
    for (const s of steps.filter((x) => x.uses)) {
      expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it("pins Grype with a sha256 checksum check", () => {
    expect(text).toMatch(/GRYPE_VERSION: "\d+\.\d+\.\d+"/);
    expect(text).toMatch(/GRYPE_SHA256: "[0-9a-f]{64}"/);
    expect(text).toContain("sha256sum -c");
  });

  it("never fails on findings", () => {
    expect(text).not.toMatch(/^\s*"?\$RUNNER_TEMP\/grype.*--fail-on/m);
  });

  it("uploads the image-scan-report artifact with per-image reports", () => {
    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.with?.name).toBe("image-scan-report");
    expect(upload?.with?.path).toBe("image-scan-report/grype-*.json");
    expect(text).toContain("grype-${name}.json");
  });

  it("scans every image release.yml publishes", () => {
    const services = [...release.matchAll(/"image":"(ghcr\.io\/app-vitals\/[^"]+)"/g)].map((m) => m[1]);
    expect(services.length).toBeGreaterThan(0);
    for (const image of [...services, "ghcr.io/app-vitals/shipwright-whisper"]) {
      expect(text).toContain(image);
    }
  });

  it("introduces no secrets or variables beyond release.yml's", () => {
    const refs = (s: string) => new Set([...s.matchAll(/\b(?:secrets|vars)\.[A-Z_]+/g)].map((m) => m[0]));
    const publish = refs(release);
    for (const ref of refs(text)) expect(publish.has(ref)).toBe(true);
  });
});
