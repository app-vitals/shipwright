/**
 * image-scan-workflow-template.md content tests.
 *
 * The template is the contract the security-scan skill reads: workflow
 * filename, artifact name, report naming, Grype pin, auth variants and the
 * never-fail-on-findings rule. Content-assertion only.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REFERENCE_PATH = join(import.meta.dir, "image-scan-workflow-template.md");
const WORKFLOW_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  ".github",
  "workflows",
  "image-scan.yml",
);

let content: string;

beforeAll(() => {
  content = existsSync(REFERENCE_PATH)
    ? readFileSync(REFERENCE_PATH, "utf-8")
    : "";
});

describe("image-scan-workflow-template.md", () => {
  it("exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("names the workflow file, triggers and artifact", () => {
    expect(content).toContain(".github/workflows/image-scan.yml");
    expect(content).toContain("workflow_dispatch");
    expect(content).toContain("schedule");
    expect(content).toContain("`image-scan-report`");
  });

  it("schedules the scan daily", () => {
    expect(content).toContain('cron: "0 5 * * *"');
  });

  it("documents the per-image report naming", () => {
    expect(content).toContain("grype-<image>.json");
  });

  it("includes both auth variants", () => {
    expect(content).toContain("### ghcr");
    expect(content).toContain("### artifact-registry");
  });

  it("states the never-fail-on-findings rule", () => {
    expect(content).toContain("never fails on findings");
    expect(content).not.toMatch(/^\s*"?\$RUNNER_TEMP\/grype.*--fail-on/m);
  });

  it("tracks the Grype pin used by this repo's image-scan workflow", () => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf-8");
    const version = workflow.match(/GRYPE_VERSION: "([\d.]+)"/)?.[1];
    const sha = workflow.match(/GRYPE_SHA256: "([0-9a-f]{64})"/)?.[1];
    expect(version).toBeDefined();
    expect(sha).toBeDefined();
    expect(content).toContain(`GRYPE_VERSION=${version}`);
    expect(content).toContain(`GRYPE_SHA256=${sha}`);
  });
});
