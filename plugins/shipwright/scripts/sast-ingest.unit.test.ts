import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { ingestSarif, type SastCatalog } from "./sast-ingest";

const catalog = yaml.load(
  readFileSync(
    join(import.meta.dir, "../references/security-class-catalog.yml"),
    "utf8",
  ),
) as SastCatalog;

const codeql = JSON.stringify({
  version: "2.1.0",
  runs: [
    {
      tool: {
        driver: {
          name: "CodeQL",
          rules: [
            {
              id: "js/hardcoded-credentials",
              properties: {
                tags: ["security", "external/cwe/cwe-798"],
                "security-severity": "9.8",
              },
            },
            {
              id: "js/missing-authz",
              properties: {
                tags: ["security", "external/cwe/cwe-862"],
                "security-severity": "7.5",
              },
            },
          ],
        },
      },
      results: [
        {
          ruleId: "js/hardcoded-credentials",
          ruleIndex: 0,
          message: { text: "Hard-coded credential." },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/a.ts" },
                region: { startLine: 12 },
              },
            },
          ],
        },
        { ruleId: "js/missing-authz", ruleIndex: 1, message: { text: "m" } },
      ],
    },
  ],
});

const semgrep = (tags: string[], level = "warning") =>
  JSON.stringify({
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Semgrep",
            rules: [{ id: "custom.rule-x", properties: { tags } }],
          },
        },
        results: [
          {
            ruleId: "custom.rule-x",
            level,
            message: { text: "found" },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: "lib/b.py" },
                  region: { startLine: 3 },
                },
              },
            ],
          },
        ],
      },
    ],
  });

describe("ingestSarif", () => {
  it("maps a CodeQL result by CWE tag and keeps the tool severity", () => {
    const r = ingestSarif(codeql, { catalog });
    expect(r.status).toBe("ok");
    const f = r.findings[0];
    expect(f.classId).toBe("lenient-crypto-secret-handling");
    expect(f.mapped).toBe(true);
    expect(f.severity).toBe("critical");
    expect(f.file).toBe("src/a.ts");
    expect(f.line).toBe(12);
    expect(f.ruleId).toBe("js/hardcoded-credentials");
  });

  it("drops results below the default precision tier unless the contract opts in", () => {
    const dropped = ingestSarif(codeql, { catalog });
    expect(dropped.findings.map((f) => f.ruleId)).toEqual([
      "js/hardcoded-credentials",
    ]);
    expect(dropped.droppedBelowTier).toBe(1);
    const kept = ingestSarif(codeql, {
      catalog,
      contract: { version: 1, precision_opt_in: ["access-control-gap"] },
    });
    expect(kept.findings.map((f) => f.classId)).toContain("access-control-gap");
    expect(kept.droppedBelowTier).toBe(0);
  });

  it("maps a Semgrep result by CWE tag text", () => {
    const r = ingestSarif(
      semgrep(["CWE-327: Use of a Broken or Risky Cryptographic Algorithm"]),
      { catalog },
    );
    expect(r.findings[0].classId).toBe("lenient-crypto-secret-handling");
    expect(r.findings[0].severity).toBe("medium");
  });

  it("falls back to the generic class with the tool rule id when unmapped", () => {
    const r = ingestSarif(semgrep(["CWE-99999: nothing"], "error"), {
      catalog,
    });
    const f = r.findings[0];
    expect(f.mapped).toBe(false);
    expect(f.classId).toBe("sast-unmapped");
    expect(f.ruleId).toBe("custom.rule-x");
    expect(f.severity).toBe("high");
  });

  it("applies a contract override from rule id to class id", () => {
    const r = ingestSarif(semgrep([]), {
      catalog,
      contract: {
        version: 1,
        sast_class_overrides: { "custom.rule-x": "supply-chain-ci" },
      },
    });
    expect(r.findings[0].classId).toBe("supply-chain-ci");
    expect(r.findings[0].mapped).toBe(true);
  });

  it("treats unparseable or non-SARIF input as skipped", () => {
    expect(ingestSarif("{not json", { catalog }).status).toBe("skipped");
    expect(ingestSarif("{}", { catalog }).status).toBe("skipped");
    expect(ingestSarif("", { catalog }).findings).toEqual([]);
  });
});
