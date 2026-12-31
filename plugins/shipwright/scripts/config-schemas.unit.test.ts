import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import * as yaml from "js-yaml";
import {
  assertSupportedSchema,
  CONFIG_FILES,
  loadSchema,
  SCHEMAS_DIR,
  type SchemaName,
  validate,
  validateText,
} from "./config-schemas.ts";
import { parseExclusionConfig } from "./coverage/exclusions.ts";
import { ENV_CHECK_IDS, MET_CHECK_IDS } from "./environments-checks.ts";
import { KINDS, SEVERITIES as PATTERN_SEVERITIES, ROUTES } from "./patterns.ts";
import { DOMAINS, HITL, parseYamlDecisions, SEVERITIES } from "./principles.ts";
import { parseSecurityContract } from "./security-contract.ts";
import {
  MATCH_KEYS,
  parsePatternExemptions,
  parseSuppressions,
} from "./suppressions.ts";

interface Sample {
  /** A file name of the right format; only its extension matters. */
  file: string;
  valid: string;
  invalid: string;
  /** Fields the invalid sample must be reported at. */
  fields: string[];
}

const SAMPLES: Record<SchemaName, Sample> = {
  suppressions: {
    file: "s.yml",
    valid: `suppressions:
  - rule: osv
    match: { cve: CVE-2026-0001, package: left-pad }
    status: accepted_risk
    reason: no fixed version
    addedBy: someone
    date: 2026-01-01
    expires: 2026-04-01
  - rule: contract
    match: { class: authz, path: src/a.ts }
    status: accepted_risk
    reason: reviewed
    addedBy: someone
    date: 2026-01-01
    expires: 2026-04-01
  - rule: environment
    match: { check: staged-canary }
    status: false_positive
    reason: nothing is deployed
    addedBy: someone
    date: 2026-01-01
patternExemptions:
  - pattern: shipwright/layering
    file: src/a.ts
    snippet: import db
    status: false_positive
    reason: not a data client
    addedBy: someone
    date: 2026-01-01
`,
    invalid: `suppressions:
  - rule: entropy
    match: { file: a.ts, line: "3" }
    status: accepted_risk
    reason: "  "
    addedBy: someone
    date: yesterday
`,
    fields: [
      "suppressions[0].match.symbol",
      "suppressions[0].match.line",
      "suppressions[0].reason",
      "suppressions[0].date",
      "suppressions[0].expires",
    ],
  },
  principles: {
    file: "p.yml",
    valid: `principles:
  - id: no-todo
    domain: todo_debt
    severity: low
    statement: No TODOs.
    pr_worthy: false
    hitl: never
  - id: old-rule
    disabled: not used here
`,
    invalid: `principles:
  - id: x
    severity: urgent
    pr_worthy: "yes"
  - id: y
    disabled: nope
    severity: low
extra: 1
`,
    fields: [
      "principles[0].severity",
      "principles[0].pr_worthy",
      "principles[1].severity",
      "extra",
    ],
  },
  "test-readiness-decisions": {
    file: "d.yml",
    valid: `decisions:
  - name: n
    item: i
    decision: d
    rationale: r
`,
    invalid: `decisions:
  - name: n
    item: i
`,
    fields: ["decisions[0].decision"],
  },
  security: {
    file: "s.yml",
    valid: `version: 1
auth:
  model: bearer
  public_routes:
    - { path: /health, reason: probe }
  route_sources: ["src/routes"]
custom_rules:
  - { id: r1, description: d, severity: high }
sast_class_overrides: { some.rule: authz }
trust_boundaries: { anything: [1] }
`,
    invalid: `auth:
  public_routes:
    - { path: /health }
  route_sources: src/routes
custom_rules: nope
`,
    fields: [
      "version",
      "auth.public_routes[0].reason",
      "auth.route_sources",
      "custom_rules",
    ],
  },
  branches: {
    file: "b.json",
    valid: `{"unbundled": ["chore/release"], "note": 1}`,
    invalid: `{"unbundled": ["ok", ""]}`,
    fields: ["unbundled[1]"],
  },
  coverage: {
    file: "c.json",
    valid: `{"maxExcludedPct": 5, "excludePrefixes": [{"path": "a", "reason": "b"}], "excludeSubstrings": [], "minLinePct": 90}`,
    invalid: `{"maxExcludedPct": 101, "excludePrefixes": [{"path": "a"}]}`,
    fields: [
      "maxExcludedPct",
      "excludePrefixes[0].reason",
      "excludeSubstrings",
    ],
  },
  "ci-escalations": {
    file: "c.json",
    valid: `[{"check": "build", "logPattern": "boom \\\\d+", "reason": "why"}]`,
    invalid: `[{"check": "build", "logPattern": 3}]`,
    fields: ["[0].logPattern", "[0].reason"],
  },
  contract: {
    file: "c.json",
    valid: `{"paths": ["api/openapi.json"]}`,
    invalid: `{"paths": "api"}`,
    fields: ["paths"],
  },
  pattern: {
    file: "p.yml",
    valid: `id: no-eval
kind: enforce
description: no eval
detector: { type: forbidden-pattern, pattern: eval }
paths: ["src/**"]
severity: critical
route: hitl
`,
    invalid: `id: no-eval
kind: maybe
detector: {}
paths: []
colour: red
`,
    fields: ["kind", "description", "detector.type", "paths", "colour"],
  },
  "pattern-baseline": {
    file: "b.json",
    valid: `{"version": 1, "entries": [{"file": "a.ts", "snippet": "x"}]}`,
    invalid: `{"version": 1, "entries": [{"file": "a.ts"}]}`,
    fields: ["entries[0].snippet"],
  },
  reliability: {
    file: "r.yml",
    valid: `services: [storefront-api, "worker-*"]
thresholds: { error_rate: 0.05 }
`,
    invalid: `services: ["two words"]
thresholds: { error_rate: high }
provider: sentry
`,
    fields: ["services[0]", "thresholds.error_rate", "provider"],
  },
};

const names = Object.keys(SAMPLES) as SchemaName[];
const check = (name: SchemaName, text: string) =>
  validateText(SAMPLES[name].file, text, loadSchema(name));
const fields = (name: SchemaName, text: string) =>
  check(name, text).map((e) => e.field);

describe("shipped config schemas", () => {
  it("are exactly the sampled ones", () => {
    const shipped = readdirSync(SCHEMAS_DIR)
      .map((f) => f.replace(/\.schema\.json$/, ""))
      .sort();
    expect(shipped).toEqual([...names].sort());
  });

  it("cover every listed config file", () => {
    for (const schema of Object.values(CONFIG_FILES))
      expect(names).toContain(schema);
  });

  for (const name of names) {
    it(`${name}: accepts a valid sample`, () => {
      expect(check(name, SAMPLES[name].valid)).toEqual([]);
    });

    it(`${name}: rejects an invalid sample, naming each field`, () => {
      const got = fields(name, SAMPLES[name].invalid);
      for (const f of SAMPLES[name].fields) expect(got).toContain(f);
    });
  }
});

describe("schemas agree with the readers", () => {
  const readers: [SchemaName, (text: string) => unknown][] = [
    ["suppressions", (t) => [parseSuppressions(t), parsePatternExemptions(t)]],
    ["security", parseSecurityContract],
    ["coverage", parseExclusionConfig],
  ];
  for (const [name, read] of readers) {
    it(name, () => {
      expect(() => read(SAMPLES[name].valid)).not.toThrow();
      expect(() => read(SAMPLES[name].invalid)).toThrow();
    });
  }

  it("test-readiness-decisions: the reader drops the invalid entry", () => {
    const s = SAMPLES["test-readiness-decisions"];
    expect(parseYamlDecisions(s.valid, "d").skipped).toEqual([]);
    expect(parseYamlDecisions(s.invalid, "d").decisions).toEqual([]);
  });

  it("list the same enum values as the code", () => {
    const at = (name: SchemaName, path: string) =>
      path
        .split(".")
        // biome-ignore lint/suspicious/noExplicitAny: walking raw JSON
        .reduce<any>((n, k) => n[k], loadSchema(name));
    const entry = "properties.principles.items.properties";
    expect(at("principles", `${entry}.domain.enum`)).toEqual([...DOMAINS]);
    expect(at("principles", `${entry}.severity.enum`)).toEqual([...SEVERITIES]);
    expect(at("principles", `${entry}.hitl.enum`)).toEqual([...HITL]);
    expect(at("pattern", "properties.kind.enum")).toEqual([...KINDS]);
    expect(at("pattern", "properties.route.enum")).toEqual([...ROUTES]);
    expect(at("pattern", "properties.severity.enum")).toEqual([
      ...PATTERN_SEVERITIES,
    ]);
    expect(
      at("suppressions", "properties.suppressions.items.properties.rule.enum"),
    ).toEqual(Object.keys(MATCH_KEYS));
  });
});

const MET_ENTRY =
  "suppressions:\n  - rule: environment\n    match: { check: preview-environment }\n    status: met\n    reason: r\n    proof: { workflow: .github/workflows/ci.yml, job: e2e }\n    addedBy: a\n    date: 2026-01-01\n";

describe("the met status, in the schema and the reader", () => {
  const cases: [string, string, string | null][] = [
    ["a valid entry", MET_ENTRY, null],
    [
      "a strict check",
      MET_ENTRY.replace("preview-environment", "lockfile"),
      "suppressions[0].match.check",
    ],
    [
      "another rule",
      MET_ENTRY.replace("rule: environment", "rule: duplication").replace(
        "check: preview-environment",
        "pattern: a",
      ),
      "suppressions[0].rule",
    ],
    [
      "another posture finding",
      MET_ENTRY.replace("rule: environment", "rule: posture").replace(
        "check: preview-environment",
        "path: SECURITY.md",
      ),
      "suppressions[0].match.path",
    ],
    [
      "the missing dependency scan",
      MET_ENTRY.replace("rule: environment", "rule: posture").replace(
        "check: preview-environment",
        "path: .github/workflows/dependency-scan.yml",
      ),
      null,
    ],
    [
      "no proof",
      MET_ENTRY.replace(/ {4}proof.*\n/, ""),
      "suppressions[0].proof",
    ],
    [
      "a workflow outside .github/workflows",
      MET_ENTRY.replace(".github/workflows/ci.yml", "ci.yml"),
      "suppressions[0].proof.workflow",
    ],
    [
      "a bad job id",
      MET_ENTRY.replace("job: e2e", "job: a b"),
      "suppressions[0].proof.job",
    ],
    [
      "a reason over two lines",
      MET_ENTRY.replace("reason: r", 'reason: "a\\nb"'),
      "suppressions[0].reason",
    ],
    [
      "an expiry date",
      `${MET_ENTRY}    expires: 2026-02-01\n`,
      "suppressions[0].expires",
    ],
    [
      "a stray proof on another status",
      MET_ENTRY.replace("status: met", "status: false_positive").replace(
        /proof:.*/,
        "proof: see ADR-1",
      ),
      null,
    ],
  ];
  for (const [name, text, field] of cases) {
    it(`agree on ${name}`, () => {
      if (field === null) {
        expect(check("suppressions", text)).toEqual([]);
        expect(() => parseSuppressions(text)).not.toThrow();
      } else {
        expect(fields("suppressions", text)).toContain(field);
        expect(() => parseSuppressions(text)).toThrow();
      }
    });
  }

  it("allow the same checks", () => {
    for (const id of ENV_CHECK_IDS) {
      const text = MET_ENTRY.replace("preview-environment", id);
      expect(check("suppressions", text).length === 0).toBe(
        MET_CHECK_IDS.includes(id),
      );
    }
  });
});

describe("reader-accepted shapes", () => {
  const ok: [SchemaName, string][] = [
    ["suppressions", ""],
    ["suppressions", "suppressions: []\n"],
    ["suppressions", "suppressions:\n"],
    ["principles", "principles:\n  # none yet\n"],
    ["principles", "{}\n"],
    ["principles", "principles:\n  - id: a\n    severity: low\n"],
    ["test-readiness-decisions", "decisions:\n"],
    ["security", "version: 2\n"],
    ["branches", ""],
    ["branches", "{}"],
    ["pattern", "id: shipwright/layering\ndisabled: no service layer\n"],
    ["pattern", "id: mine\nextends: shipwright/layering\n"],
    ["pattern", "id: mine\nextends: shipwright/layering\ndetector: {}\n"],
    [
      "pattern",
      "id: mine\nextends: shipwright/layering\ndetector: {replace: [from], from: [a], allow: [b]}\n",
    ],
    ["pattern-baseline", `{"entries": []}`],
    ["ci-escalations", "[]"],
  ];
  for (const [name, text] of ok) {
    it(`${name} accepts ${JSON.stringify(text)}`, () => {
      expect(check(name, text)).toEqual([]);
    });
  }

  const bad: [SchemaName, string, string][] = [
    ["principles", "", "(root)"],
    ["security", "", "(root)"],
    ["coverage", "", "(root)"],
    ["test-readiness-decisions", "{}\n", "decisions"],
    ["pattern", "id: a/b\nextends: shipwright/layering\n", "id"],
    [
      "pattern",
      "id: mine\nextends: shipwright/layering\ndetector: {replace: [pattern]}\n",
      "detector.replace[0]",
    ],
    ["pattern", "id: mine\ndisabled: why\n", "id"],
    ["pattern", "id: shipwright/layering\ndisabled: w\nroute: auto\n", "route"],
    [
      "suppressions",
      "suppressions:\n  - rule: posture\n    match: { path: a }\n    status: false_positive\n    reason: r\n    addedBy: a\n    date: 2026-01-01\n    expires: 2026-02-01\n",
      "suppressions[0].expires",
    ],
    [
      "suppressions",
      "suppressions:\n  - rule: contract\n    match: { class: c, path: p }\n    status: false_positive\n    reason: r\n    addedBy: a\n    date: 2026-01-01\n",
      "suppressions[0].status",
    ],
    [
      "suppressions",
      "suppressions:\n  - rule: environment\n    match: {}\n    status: false_positive\n    reason: r\n    addedBy: a\n    date: 2026-01-01\n",
      "suppressions[0].match.check",
    ],
    [
      "suppressions",
      "suppressions:\n  - rule: environment\n    match: { check: lockfile, path: a }\n    status: false_positive\n    reason: r\n    addedBy: a\n    date: 2026-01-01\n",
      "suppressions[0].match.path",
    ],
    [
      "suppressions",
      "patternExemptions:\n  - line: 3\n",
      "patternExemptions[0].line",
    ],
  ];
  for (const [name, text, field] of bad) {
    it(`${name} rejects ${JSON.stringify(text)} at ${field}`, () => {
      expect(fields(name, text)).toContain(field);
    });
  }
});

describe("error messages", () => {
  const secret = "hunter2-do-not-print";

  it("never echo a value", () => {
    const errors = [
      ...check(
        "suppressions",
        `suppressions:\n  - rule: ${secret}\n    status: ${secret}\n    date: ${secret}\n`,
      ),
      ...check("coverage", `{"maxExcludedPct": "${secret}"}`),
      ...check("security", `version: ${secret}\n`),
    ];
    expect(errors.length).toBeGreaterThan(2);
    expect(JSON.stringify(errors)).not.toContain(secret);
  });

  it("report unparseable JSON and YAML without content", () => {
    for (const [name, text, format] of [
      ["coverage", `{"a": ${secret}`, "JSON"],
      ["security", `a: [${secret}\n`, "YAML"],
    ] as const) {
      const errors = check(name, text);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.field).toBe("(root)");
      expect(errors[0]?.message).toContain(`not valid ${format}`);
      expect(JSON.stringify(errors)).not.toContain(secret);
    }
    // The parser really does quote the source, so the message must not be its.
    expect(() => yaml.load(`a: [${secret}\n`)).toThrow(secret);
  });
});

describe("validator", () => {
  it("rejects a schema keyword it does not implement, at any depth", () => {
    for (const schema of [
      { oneOf: [] },
      { properties: { a: { maxLength: 1 } } },
      { items: { $ref: "#/x" } },
      { additionalProperties: { format: "date" } },
      { allOf: [{ if: { not: {} } }] },
      { type: "text" },
      { items: [{}] },
    ])
      expect(() => assertSupportedSchema(schema, "t")).toThrow("t:");
  });

  it("loads every shipped schema", () => {
    for (const name of names) expect(() => loadSchema(name)).not.toThrow();
  });

  it("applies keywords only to the instance type they are about", () => {
    expect(validate(3, { pattern: "a", required: ["x"], minItems: 1 })).toEqual(
      [],
    );
  });

  it("treats integer as a whole number", () => {
    expect(validate(1.5, { type: "integer" })).toHaveLength(1);
    expect(validate(2, { type: "integer" })).toEqual([]);
    expect(validate(2, { type: "number" })).toEqual([]);
  });

  it("does not take inherited keys for declared properties", () => {
    expect(
      validate(JSON.parse(`{"constructor": 1, "__proto__": 2}`), {
        properties: {},
        additionalProperties: false,
      }).map((e) => e.field),
    ).toEqual(["constructor", "__proto__"]);
  });
});
