/**
 * dependency-scan-workflow-template.md content tests.
 *
 * The template is the contract the security-scan skill reads: workflow
 * filename, triggers, artifact name, report file, osv-scanner pin and the
 * never-fail-on-findings rule. Content-assertion only.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REFERENCE_PATH = join(
  import.meta.dir,
  "dependency-scan-workflow-template.md",
);
const SECURITY_SCAN_PATH = join(
  import.meta.dir,
  "..",
  "skills",
  "security-scan",
  "SKILL.md",
);

let content: string;

beforeAll(() => {
  content = existsSync(REFERENCE_PATH)
    ? readFileSync(REFERENCE_PATH, "utf-8")
    : "";
});

describe("dependency-scan-workflow-template.md", () => {
  it("exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("names the workflow file, triggers and artifact", () => {
    expect(content).toContain(".github/workflows/dependency-scan.yml");
    expect(content).toContain("workflow_dispatch");
    expect(content).toContain("pull_request");
    expect(content).toContain("schedule");
    expect(content).toContain("`dependency-scan-report`");
  });

  it("names the report file", () => {
    expect(content).toContain("`osv-report.json`");
  });

  it("states the never-fail-on-findings rule", () => {
    expect(content).toContain("never fails on findings");
    expect(content).toContain("0|1) ;;");
  });

  it("uses no repository secrets", () => {
    expect(content).not.toContain("${{ secrets.");
    expect(content).toContain("| Secrets | none");
  });

  it("tracks the osv-scanner pin used by the security-scan skill", () => {
    const skill = readFileSync(SECURITY_SCAN_PATH, "utf-8");
    const version = skill.match(
      /osv-scanner\/releases\/download\/v([\d.]+)\//,
    )?.[1];
    const sha = skill.match(/([0-9a-f]{64})\s+\$TOOLS_DIR\/osv-scanner/)?.[1];
    expect(version).toBeDefined();
    expect(sha).toBeDefined();
    expect(content).toContain(`OSV_SCANNER_VERSION=${version}`);
    expect(content).toContain(`OSV_SCANNER_SHA256=${sha}`);
    expect(content).toContain(`OSV_SCANNER_VERSION: "${version}"`);
  });
});
