import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { ingestDir, ingestSarif, type SastCatalog } from "./sast-ingest";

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

  it("maps by CWE before OWASP when a rule carries both tag kinds", () => {
    const r = ingestSarif(semgrep(["CWE-798", "OWASP-A10:2025 - X"]), {
      catalog,
    });
    expect(r.droppedBelowTier).toBe(0);
    expect(r.findings[0].classId).toBe("lenient-crypto-secret-handling");
  });

  it("drops opt-in classes even at tier medium unless the contract opts in", () => {
    const dropped = ingestSarif(semgrep(["CWE-778"]), {
      catalog,
      tier: "medium",
    });
    expect(dropped.findings).toEqual([]);
    expect(dropped.droppedBelowTier).toBe(1);
    const kept = ingestSarif(semgrep(["CWE-778"]), {
      catalog,
      tier: "medium",
      contract: { version: 1, precision_opt_in: ["missing-audit-trail"] },
    });
    expect(kept.findings.map((f) => f.classId)).toEqual([
      "missing-audit-trail",
    ]);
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

  it("lets a contract override beat a matching CWE tag", () => {
    const r = ingestSarif(semgrep(["CWE-798"]), {
      catalog,
      contract: {
        version: 1,
        sast_class_overrides: { "custom.rule-x": "supply-chain-ci" },
      },
    });
    expect(r.findings[0].classId).toBe("supply-chain-ci");
  });

  it.each([
    ["9.0", "critical"],
    ["8.9", "high"],
    ["7.0", "high"],
    ["6.9", "medium"],
    ["4.0", "medium"],
    ["3.9", "low"],
  ])("maps security-severity %s to %s", (score, expected) => {
    const sarif = JSON.stringify({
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
                    tags: ["external/cwe/cwe-798"],
                    "security-severity": score,
                  },
                },
              ],
            },
          },
          results: [
            { ruleId: "js/hardcoded-credentials", message: { text: "m" } },
          ],
        },
      ],
    });
    expect(ingestSarif(sarif, { catalog }).findings[0].severity).toBe(
      expected as "high" | "medium" | "low",
    );
  });

  const levelSarif = (
    rule: Record<string, unknown>,
    result: Record<string, unknown>,
  ) =>
    JSON.stringify({
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "CodeQL",
              rules: [
                {
                  id: "js/hardcoded-credentials",
                  properties: { tags: ["external/cwe/cwe-798"] },
                  ...rule,
                },
              ],
            },
          },
          results: [
            {
              ruleId: "js/hardcoded-credentials",
              message: { text: "m" },
              ...result,
            },
          ],
        },
      ],
    });

  it("defaults a missing level to warning (medium) per SARIF", () => {
    expect(
      ingestSarif(levelSarif({}, {}), { catalog }).findings[0].severity,
    ).toBe("medium");
  });

  it("falls back to the rule's defaultConfiguration.level", () => {
    const sarif = levelSarif({ defaultConfiguration: { level: "error" } }, {});
    expect(ingestSarif(sarif, { catalog }).findings[0].severity).toBe("high");
  });

  it("lets an explicit result level win over the rule default", () => {
    const sarif = levelSarif(
      { defaultConfiguration: { level: "error" } },
      { level: "note" },
    );
    expect(ingestSarif(sarif, { catalog }).findings[0].severity).toBe("low");
  });

  it("treats unparseable or non-SARIF input as skipped", () => {
    expect(ingestSarif("{not json", { catalog }).status).toBe("skipped");
    expect(ingestSarif("{}", { catalog }).status).toBe("skipped");
    expect(ingestSarif("", { catalog }).findings).toEqual([]);
  });
});

describe("CodeQL extension rules", () => {
  const ext = JSON.stringify({
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: { name: "CodeQL", rules: [] },
          extensions: [
            { name: "other/pack", rules: [{ id: "x/unrelated" }] },
            {
              name: "codeql/javascript-queries",
              rules: [
                {
                  id: "js/hardcoded-credentials",
                  properties: {
                    tags: ["security", "external/cwe/cwe-798"],
                    "security-severity": "9.8",
                  },
                },
              ],
            },
          ],
        },
        results: [
          {
            ruleId: "js/hardcoded-credentials",
            rule: {
              id: "js/hardcoded-credentials",
              index: 0,
              toolComponent: { index: 1 },
            },
            message: { text: "m" },
          },
        ],
      },
    ],
  });

  it("resolves tags and security-severity through tool.extensions", () => {
    const f = ingestSarif(ext, { catalog }).findings[0];
    expect(f.classId).toBe("lenient-crypto-secret-handling");
    expect(f.mapped).toBe(true);
    expect(f.severity).toBe("critical");
  });
});

describe("OWASP tag handling", () => {
  it("falls back to an OWASP-tag-only mapping for the catalog edition", () => {
    const sast = catalog.classes.find(
      (c) => c.detection === "sast-mapped" && c.precision === "high",
    );
    expect(sast).toBeDefined();
    const r = ingestSarif(semgrep([`OWASP-${sast?.owasp}:2025 - X`]), {
      catalog,
      tier: "medium",
    });
    expect(r.findings[0].mapped).toBe(true);
  });

  it("ignores OWASP tags from another edition", () => {
    const r = ingestSarif(semgrep(["OWASP-A03:2021 - Injection"]), {
      catalog,
      tier: "medium",
    });
    expect(r.findings[0].classId).toBe("sast-unmapped");
  });
});

describe("ingestDir", () => {
  const mk = (files: Record<string, string>) => {
    const d = mkdtempSync(join(tmpdir(), "sast-"));
    for (const [n, c] of Object.entries(files)) writeFileSync(join(d, n), c);
    return d;
  };

  it("skips the whole artifact when one file is unparseable", () => {
    const r = ingestDir(mk({ "a.sarif": codeql, "b.sarif": "{bad" }), {
      catalog,
    });
    expect(r.status).toBe("skipped");
    expect(r.findings).toEqual([]);
  });

  it("skips when there is no .sarif file", () => {
    const r = ingestDir(mk({ "readme.txt": "x" }), { catalog });
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain("no SARIF");
  });

  it("merges findings from every valid file", () => {
    const r = ingestDir(mk({ "a.sarif": codeql, "b.sarif.json": codeql }), {
      catalog,
    });
    expect(r.status).toBe("ok");
    expect(r.findings.length).toBe(2);
  });
});
