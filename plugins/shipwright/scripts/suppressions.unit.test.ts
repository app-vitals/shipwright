/**
 * plugins/shipwright/scripts/suppressions.unit.test.ts
 *
 * Unit tests for suppressions.ts — parse, match and expiry of
 * `.shipwright/suppressions.yml`. Pure functions; time is injected via Clock.
 */

import { describe, expect, test } from "bun:test";
import type { Clock } from "./clock.ts";
import {
  DEFAULT_ACCEPTED_RISK_DAYS,
  defaultExpiry,
  evaluateExpiry,
  filterFindings,
  findSuppression,
  parsePatternExemptions,
  parseSuppressions,
  type Suppression,
  SuppressionsError,
} from "./suppressions.ts";

const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });

const VALID = `
suppressions:
  - rule: osv
    match: { cve: CVE-2024-1234, package: lodash }
    status: accepted_risk
    reason: Not reachable from our code
    addedBy: dave
    date: 2026-01-01
    expires: 2026-04-01
  - rule: grype
    match: { cve: CVE-2024-9999, package: openssl }
    status: false_positive
    reason: Distro backport
    addedBy: dan
    date: "2026-01-02"
  - rule: entropy
    match: { file: src/a.ts, symbol: doThing }
    status: false_positive
    reason: Intentional
    addedBy: dan
    date: 2026-01-03
  - rule: posture
    match: { path: .github/workflows/ci.yml }
    status: accepted_risk
    reason: Tracked elsewhere
    addedBy: dave
    date: 2026-01-04
    expires: 2026-05-01
`;

function errorsOf(text: string): string[] {
  try {
    parseSuppressions(text);
  } catch (e) {
    expect(e).toBeInstanceOf(SuppressionsError);
    return (e as SuppressionsError).errors;
  }
  throw new Error("expected parse to throw");
}

describe("parseSuppressions", () => {
  test("parses valid entries and normalizes dates to YYYY-MM-DD", () => {
    const entries = parseSuppressions(VALID);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({
      rule: "osv",
      status: "accepted_risk",
      date: "2026-01-01",
      expires: "2026-04-01",
    });
    expect(entries[1]?.date).toBe("2026-01-02");
    expect(entries[1]?.expires).toBeUndefined();
  });

  test("empty / missing list yields no entries", () => {
    expect(parseSuppressions("")).toEqual([]);
    expect(parseSuppressions("suppressions: []")).toEqual([]);
  });

  test("rejects accepted_risk without expires", () => {
    const errs = errorsOf(`
suppressions:
  - rule: osv
    match: { cve: CVE-1, package: p }
    status: accepted_risk
    reason: x
    addedBy: a
    date: 2026-01-01
`);
    expect(errs.join("\n")).toMatch(
      /suppressions\[0\].*expires.*required.*accepted_risk/,
    );
  });

  test("rejects missing or blank reason", () => {
    const base = (reasonLine: string) => `
suppressions:
  - rule: posture
    match: { path: a }
    status: false_positive
${reasonLine}
    addedBy: a
    date: 2026-01-01
`;
    expect(errorsOf(base("")).join("\n")).toMatch(
      /suppressions\[0\].*reason.*required/,
    );
    expect(errorsOf(base('    reason: "  "')).join("\n")).toMatch(/reason/);
  });

  test("rejects false_positive with expires", () => {
    const errs = errorsOf(`
suppressions:
  - rule: posture
    match: { path: a }
    status: false_positive
    reason: r
    addedBy: a
    date: 2026-01-01
    expires: 2027-01-01
`);
    expect(errs.join("\n")).toMatch(/false_positive.*never expire/);
  });

  test("rejects unknown rule, status, bad dates and missing addedBy", () => {
    const errs = errorsOf(`
suppressions:
  - rule: nope
    match: { path: a }
    status: maybe
    reason: r
    date: 01/01/2026
`).join("\n");
    expect(errs).toMatch(/unknown rule "nope"/);
    expect(errs).toMatch(/status.*false_positive.*accepted_risk/);
    expect(errs).toMatch(/addedBy.*required/);
    expect(errs).toMatch(/date.*YYYY-MM-DD/);
  });

  test("rejects incomplete or line-number match keys", () => {
    const errs = errorsOf(`
suppressions:
  - rule: osv
    match: { cve: CVE-1 }
    status: false_positive
    reason: r
    addedBy: a
    date: 2026-01-01
  - rule: entropy
    match: { file: a.ts, symbol: f, line: 12 }
    status: false_positive
    reason: r
    addedBy: a
    date: 2026-01-01
`).join("\n");
    expect(errs).toMatch(/suppressions\[0\].*match\.package/);
    expect(errs).toMatch(/suppressions\[1\].*line/);
  });

  test("rejects expires before date and reports all errors together", () => {
    const errs = errorsOf(`
suppressions:
  - rule: posture
    match: { path: a }
    status: accepted_risk
    reason: r
    addedBy: a
    date: 2026-02-01
    expires: 2026-01-01
  - rule: posture
    status: false_positive
    reason: r
    addedBy: a
    date: 2026-01-01
`);
    expect(errs.length).toBeGreaterThanOrEqual(2);
    expect(errs.join("\n")).toMatch(/expires.*before/);
    expect(errs.join("\n")).toMatch(/suppressions\[1\].*match/);
  });

  test("rejects malformed yaml and non-list root", () => {
    expect(() => parseSuppressions("suppressions: [")).toThrow(
      SuppressionsError,
    );
    expect(errorsOf("suppressions: nope").join("\n")).toMatch(/must be a list/);
  });
});

describe("findSuppression (matching)", () => {
  const entries = parseSuppressions(VALID);
  const NOW = clockAt("2026-02-01T00:00:00Z");

  test("osv matches on cve + package", () => {
    expect(
      findSuppression(
        entries,
        { rule: "osv", cve: "CVE-2024-1234", package: "lodash" },
        NOW,
      )?.reason,
    ).toBe("Not reachable from our code");
    expect(
      findSuppression(
        entries,
        { rule: "osv", cve: "CVE-2024-1234", package: "other" },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      findSuppression(
        entries,
        { rule: "osv", cve: "CVE-0000-0000", package: "lodash" },
        NOW,
      ),
    ).toBeUndefined();
  });

  test("grype matches on cve + package and rule must agree", () => {
    expect(
      findSuppression(
        entries,
        { rule: "grype", cve: "CVE-2024-9999", package: "openssl" },
        NOW,
      ),
    ).toBeDefined();
    expect(
      findSuppression(
        entries,
        { rule: "osv", cve: "CVE-2024-9999", package: "openssl" },
        NOW,
      ),
    ).toBeUndefined();
  });

  test("entropy matches on file + symbol", () => {
    expect(
      findSuppression(
        entries,
        { rule: "entropy", file: "src/a.ts", symbol: "doThing" },
        NOW,
      ),
    ).toBeDefined();
    expect(
      findSuppression(
        entries,
        { rule: "entropy", file: "src/a.ts", symbol: "x" },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      findSuppression(
        entries,
        { rule: "entropy", file: "src/b.ts", symbol: "doThing" },
        NOW,
      ),
    ).toBeUndefined();
  });

  test("posture matches on path", () => {
    expect(
      findSuppression(
        entries,
        { rule: "posture", path: ".github/workflows/ci.yml" },
        NOW,
      ),
    ).toBeDefined();
    expect(
      findSuppression(entries, { rule: "posture", path: "other" }, NOW),
    ).toBeUndefined();
  });

  test("line numbers do not affect matching", () => {
    const a = findSuppression(
      entries,
      { rule: "entropy", file: "src/a.ts", symbol: "doThing", line: 10 },
      NOW,
    );
    const b = findSuppression(
      entries,
      { rule: "entropy", file: "src/a.ts", symbol: "doThing", line: 999 },
      NOW,
    );
    expect(a).toBeDefined();
    expect(a).toBe(b);
  });

  test("CVE ids compare case-insensitively", () => {
    expect(
      findSuppression(
        entries,
        { rule: "osv", cve: "cve-2024-1234", package: "lodash" },
        NOW,
      ),
    ).toBeDefined();
  });
});

describe("expiry", () => {
  const parsed = parseSuppressions(VALID);
  const accepted = parsed[0] as Suppression;
  const falsePositive = parsed[1] as Suppression;

  test("accepted_risk is active through the whole expires day (UTC) and expired the next instant", () => {
    expect(
      evaluateExpiry(accepted, clockAt("2026-03-31T23:59:59Z")).expired,
    ).toBe(false);
    expect(
      evaluateExpiry(accepted, clockAt("2026-04-01T00:00:00Z")).expired,
    ).toBe(false);
    expect(
      evaluateExpiry(accepted, clockAt("2026-04-01T23:59:59.999Z")).expired,
    ).toBe(false);
    expect(
      evaluateExpiry(accepted, clockAt("2026-04-02T00:00:00Z")).expired,
    ).toBe(true);
  });

  test("reports whole days remaining (floored)", () => {
    expect(
      evaluateExpiry(accepted, clockAt("2026-03-30T12:00:00Z")).daysRemaining,
    ).toBe(2);
  });

  test("false_positive never expires", () => {
    const r = evaluateExpiry(falsePositive, clockAt("2099-01-01T00:00:00Z"));
    expect(r.expired).toBe(false);
    expect(r.daysRemaining).toBeNull();
  });

  test("findSuppression skips expired entries unless includeExpired", () => {
    const f = { rule: "osv", cve: "CVE-2024-1234", package: "lodash" } as const;
    expect(
      findSuppression(
        parseSuppressions(VALID),
        f,
        clockAt("2026-04-02T00:00:00Z"),
      ),
    ).toBeUndefined();
    expect(
      findSuppression(
        parseSuppressions(VALID),
        f,
        clockAt("2026-04-02T00:00:00Z"),
        { includeExpired: true },
      ),
    ).toBeDefined();
    expect(
      findSuppression(
        parseSuppressions(VALID),
        f,
        clockAt("2026-04-01T12:00:00Z"),
      ),
    ).toBeDefined();
  });

  test("defaultExpiry adds 90 days", () => {
    expect(DEFAULT_ACCEPTED_RISK_DAYS).toBe(90);
    expect(defaultExpiry("2026-01-01")).toBe("2026-04-01");
    expect(defaultExpiry("2026-01-01", 30)).toBe("2026-01-31");
  });
});

describe("filterFindings", () => {
  const entries = parseSuppressions(VALID);
  const clock = clockAt("2026-02-01T00:00:00Z");

  test("drops matching findings and counts them as suppressed", () => {
    const findings = [
      { rule: "osv", cve: "CVE-2024-1234", package: "lodash", line: 3 },
      { rule: "osv", cve: "CVE-2024-9999", package: "lodash" },
    ];
    const r = filterFindings(entries, findings, clock);
    expect(r.suppressed).toHaveLength(1);
    expect(r.kept).toEqual([findings[1]]);
    expect(r.expired).toEqual([]);
  });

  test("expired entries stop suppressing and are reported", () => {
    const findings = [{ rule: "osv", cve: "CVE-2024-1234", package: "lodash" }];
    const r = filterFindings(
      entries,
      findings,
      clockAt("2026-05-01T00:00:00Z"),
    );
    expect(r.kept).toEqual(findings);
    expect(r.suppressed).toEqual([]);
    expect(r.expired).toHaveLength(1);
    expect(r.expired[0].match.cve).toBe("CVE-2024-1234");
  });
});

describe("alias-aware matching", () => {
  const NOW = clockAt("2026-02-01T00:00:00Z");
  const entry = (cve: string, extra = "", pkg = "mysql2") =>
    parseSuppressions(`
suppressions:
  - rule: grype
    match: { cve: ${cve}, package: ${pkg} }
    status: false_positive
    reason: Not reachable
    addedBy: dan
    date: 2026-01-01
${extra}`);
  const finding = (over: Record<string, unknown>) => ({
    rule: "grype",
    package: "mysql2",
    ...over,
  });

  test("CVE entry matches a GHSA finding that lists the CVE as alias", () => {
    const f = finding({
      cve: "GHSA-f763-mv98-7rv9",
      aliases: ["CVE-2026-139877"],
    });
    expect(findSuppression(entry("CVE-2026-139877"), f, NOW)).toBeDefined();
  });

  test("GHSA entry matches a CVE finding that lists the GHSA as alias", () => {
    const f = finding({
      cve: "CVE-2026-139877",
      aliases: ["GHSA-f763-mv98-7rv9"],
    });
    expect(findSuppression(entry("GHSA-f763-mv98-7rv9"), f, NOW)).toBeDefined();
  });

  test("GO id entry matches via alias", () => {
    const f = finding({ cve: "CVE-2026-1", aliases: ["GO-2026-0001"] });
    expect(findSuppression(entry("GO-2026-0001"), f, NOW)).toBeDefined();
  });

  test("alias comparison is case-insensitive", () => {
    const f = finding({ cve: "x", aliases: ["ghsa-f763-mv98-7rv9"] });
    expect(findSuppression(entry("GHSA-F763-MV98-7RV9"), f, NOW)).toBeDefined();
  });

  test("lower-case entry id matches an upper-case alias", () => {
    const f = finding({
      cve: "CVE-2026-139877",
      aliases: ["GHSA-F763-MV98-7RV9"],
    });
    expect(findSuppression(entry("ghsa-f763-mv98-7rv9"), f, NOW)).toBeDefined();
  });

  test("osv rule is alias-aware too", () => {
    const e = parseSuppressions(`
suppressions:
  - rule: osv
    match: { cve: CVE-2026-5, package: lodash }
    status: false_positive
    reason: r
    addedBy: dan
    date: 2026-01-01
`);
    const f = {
      rule: "osv",
      package: "lodash",
      cve: "GHSA-a",
      aliases: ["CVE-2026-5"],
    };
    expect(findSuppression(e, f, NOW)).toBeDefined();
  });

  test("same advisory but different package does not match", () => {
    const f = finding({
      package: "other",
      cve: "GHSA-f763-mv98-7rv9",
      aliases: ["CVE-2026-139877"],
    });
    expect(findSuppression(entry("CVE-2026-139877"), f, NOW)).toBeUndefined();
  });

  test("finding without aliases behaves as before", () => {
    const e = entry("CVE-2026-139877");
    expect(
      findSuppression(e, finding({ cve: "CVE-2026-139877" }), NOW),
    ).toBeDefined();
    expect(
      findSuppression(e, finding({ cve: "GHSA-f763-mv98-7rv9" }), NOW),
    ).toBeUndefined();
  });

  test("expired entry with a matching alias does not suppress", () => {
    const e = parseSuppressions(`
suppressions:
  - rule: grype
    match: { cve: CVE-2026-139877, package: mysql2 }
    status: accepted_risk
    reason: r
    addedBy: dan
    date: 2026-01-01
    expires: 2026-01-15
`);
    const f = finding({ cve: "GHSA-x", aliases: ["CVE-2026-139877"] });
    expect(findSuppression(e, f, NOW)).toBeUndefined();
    expect(filterFindings(e, [f], NOW).kept).toHaveLength(1);
  });
});

describe("duplication rule", () => {
  const DUP = `
suppressions:
  - rule: duplication
    match: { pattern: No abstraction layer over Claude Code }
    status: false_positive
    reason: Direct coupling is by design
    addedBy: dan
    date: 2026-01-05
  - rule: duplication
    match: { pattern: Parallel retry loops }
    status: accepted_risk
    reason: Converge after the rewrite
    addedBy: dan
    date: 2026-01-05
    expires: 2026-03-01
`;

  test("parses and matches on pattern", () => {
    const entries = parseSuppressions(DUP);
    expect(entries).toHaveLength(2);
    const now = clockAt("2026-02-01T00:00:00Z");
    expect(
      findSuppression(
        entries,
        {
          rule: "duplication",
          pattern: "No abstraction layer over Claude Code",
        },
        now,
      ),
    ).toBeDefined();
    expect(
      findSuppression(entries, { rule: "duplication", pattern: "other" }, now),
    ).toBeUndefined();
  });

  test("expired accepted_risk duplication entry resurfaces", () => {
    const entries = parseSuppressions(DUP);
    const finding = { rule: "duplication", pattern: "Parallel retry loops" };
    expect(
      findSuppression(entries, finding, clockAt("2026-04-01T00:00:00Z")),
    ).toBeUndefined();
  });

  test("requires match.pattern and rejects other keys", () => {
    expect(
      errorsOf(
        "suppressions:\n  - rule: duplication\n    match: { file: a.ts }\n    status: false_positive\n    reason: r\n    addedBy: d\n    date: 2026-01-01\n",
      ).join("\n"),
    ).toContain("match.pattern is required");
  });
});

describe("contract rule", () => {
  const entries = parseSuppressions(`
suppressions:
  - rule: contract
    match: { class: access-control-gap, path: src/routes/reports.ts }
    status: accepted_risk
    reason: Internal-only route
    addedBy: dave
    date: 2026-01-01
    expires: 2026-04-01
`);
  const finding = {
    rule: "contract",
    class: "access-control-gap",
    path: "src/routes/reports.ts",
    line: 12,
  };

  test("matches on class + path and suppresses while active", () => {
    const clock = { now: () => new Date("2026-02-01T00:00:00Z") };
    expect(findSuppression(entries, finding, clock)).toBeDefined();
    expect(
      findSuppression(entries, { ...finding, class: "other" }, clock),
    ).toBeUndefined();
    expect(
      findSuppression(entries, { ...finding, path: "src/other.ts" }, clock),
    ).toBeUndefined();
  });

  test("expired entry does not suppress", () => {
    const clock = { now: () => new Date("2026-04-02T00:00:00Z") };
    expect(findSuppression(entries, finding, clock)).toBeUndefined();
  });

  test("rejects false_positive: the class + path key is file-wide", () => {
    expect(() =>
      parseSuppressions(`
suppressions:
  - rule: contract
    match: { class: access-control-gap, path: src/routes/reports.ts }
    status: false_positive
    reason: x
    addedBy: a
    date: 2026-01-01
`),
    ).toThrow(/rule "contract" entries must be accepted_risk with expires/);
  });

  test("requires class and path, rejects line", () => {
    expect(() =>
      parseSuppressions(`
suppressions:
  - rule: contract
    match: { class: access-control-gap, line: 3 }
    status: accepted_risk
    reason: x
    addedBy: a
    date: 2026-01-01
    expires: 2026-04-01
`),
    ).toThrow(/match\.path is required/);
  });
});

describe("environment rule", () => {
  const file = (match: string) =>
    `suppressions:\n  - rule: environment\n    match: ${match}\n    status: false_positive\n    reason: r\n    addedBy: d\n    date: 2026-01-01\n`;

  test("parses and matches on check", () => {
    const entries = parseSuppressions(file("{ check: lockfile }"));
    const now = clockAt("2026-02-01T00:00:00Z");
    expect(
      findSuppression(entries, { rule: "environment", check: "lockfile" }, now),
    ).toBeDefined();
    expect(
      findSuppression(
        entries,
        { rule: "environment", check: "staged-canary" },
        now,
      ),
    ).toBeUndefined();
  });

  test("requires match.check and rejects other keys", () => {
    const errors = errorsOf(file("{ path: a }")).join("\n");
    expect(errors).toContain("match.check is required");
    expect(errors).toContain("unexpected match.path");
  });

  test("leaves check ids to the consumer", () => {
    expect(parseSuppressions(file("{ check: anything }"))).toHaveLength(1);
  });
});

// ─── patternExemptions ───────────────────────────────────────────────────────

const EXEMPTION: Record<string, string> = {
  pattern: "no-eval",
  file: "src/a.ts",
  snippet: "'eval(input);'",
  status: "accepted_risk",
  reason: "Sandboxed input",
  addedBy: "dave",
  date: "2026-01-01",
  expires: "2026-04-01",
};

/** One-entry exemptions file; a field set to undefined is omitted. */
const exemptions = (over: Record<string, string | undefined> = {}) => {
  const fields = Object.entries({ ...EXEMPTION, ...over })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `    ${k}: ${v}`);
  return `patternExemptions:\n  -\n${fields.join("\n")}\n`;
};

const exemptionErrors = (text: string): string[] => {
  try {
    parsePatternExemptions(text);
  } catch (e) {
    expect(e).toBeInstanceOf(SuppressionsError);
    return (e as SuppressionsError).errors;
  }
  throw new Error("expected a SuppressionsError");
};

describe("parsePatternExemptions", () => {
  test("parses an entry", () => {
    expect(parsePatternExemptions(exemptions())).toEqual([
      {
        pattern: "no-eval",
        file: "src/a.ts",
        snippet: "eval(input);",
        status: "accepted_risk",
        reason: "Sandboxed input",
        addedBy: "dave",
        date: "2026-01-01",
        expires: "2026-04-01",
      },
    ]);
  });

  test.each([
    ["an empty file", ""],
    ["a file without the key", VALID],
    ["an empty list", "patternExemptions: []\n"],
  ])("yields no entries for %s", (_name, text) => {
    expect(parsePatternExemptions(text)).toEqual([]);
  });

  test.each(["pattern", "file", "snippet", "reason", "addedBy", "date"])(
    "rejects a missing %s",
    (field) => {
      const errors = exemptionErrors(exemptions({ [field]: undefined }));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toStartWith(`patternExemptions[0]: ${field} `);
    },
  );

  test("rejects a blank reason", () => {
    expect(exemptionErrors(exemptions({ reason: '"  "' }))).toEqual([
      "patternExemptions[0]: reason is required and must be non-empty",
    ]);
  });

  test.each(["line", "column"])("rejects a %s key", (key) => {
    expect(exemptionErrors(exemptions({ [key]: "3" }))).toEqual([
      `patternExemptions[0]: ${key} is not allowed; entries match on line text, not position`,
    ]);
  });

  test("rejects an unknown key", () => {
    expect(exemptionErrors(exemptions({ glob: "src/**" }))).toEqual([
      'patternExemptions[0]: unknown key "glob"',
    ]);
  });

  test("applies the CVE status, date and expiry rules", () => {
    expect(exemptionErrors(exemptions({ status: "ignored" }))[0]).toContain(
      "status must be false_positive or accepted_risk",
    );
    expect(exemptionErrors(exemptions({ expires: undefined }))[0]).toContain(
      "expires is required for accepted_risk (suggested: 2026-04-01)",
    );
    expect(
      exemptionErrors(exemptions({ status: "false_positive" }))[0],
    ).toContain("false_positive entries never expire");
    expect(exemptionErrors(exemptions({ expires: "2025-12-31" }))[0]).toContain(
      "is before date",
    );
    expect(exemptionErrors(exemptions({ date: "soon" }))[0]).toContain(
      "date is required and must be YYYY-MM-DD",
    );
  });

  test("lists every problem across entries", () => {
    const errors = exemptionErrors(
      "patternExemptions:\n  - nope\n  - pattern: no-eval\n",
    );
    expect(errors[0]).toBe("patternExemptions[0]: entry must be a mapping");
    expect(errors.length).toBeGreaterThan(3);
  });

  test("rejects a key that is not a list", () => {
    expect(exemptionErrors("patternExemptions: {}\n")).toEqual([
      "`patternExemptions` must be a list",
    ]);
  });

  test("reports a YAML syntax error", () => {
    expect(exemptionErrors("patternExemptions: [\n")[0]).toStartWith(
      "YAML parse error",
    );
  });

  test("expires at the end of the expires day", () => {
    const [entry] = parsePatternExemptions(exemptions());
    if (!entry) throw new Error("no entry");
    const at = (iso: string) => evaluateExpiry(entry, clockAt(iso)).expired;
    expect(at("2026-04-01T23:59:59Z")).toBe(false);
    expect(at("2026-04-02T00:00:00Z")).toBe(true);
  });

  test("never expires a false_positive exemption", () => {
    const [entry] = parsePatternExemptions(
      exemptions({ status: "false_positive", expires: undefined }),
    );
    if (!entry) throw new Error("no entry");
    expect(evaluateExpiry(entry, clockAt("2099-01-01T00:00:00Z"))).toEqual({
      expired: false,
      daysRemaining: null,
    });
  });

  test("counts down the whole days an accepted_risk exemption has left", () => {
    const [entry] = parsePatternExemptions(exemptions());
    if (!entry) throw new Error("no entry");
    const left = (iso: string) =>
      evaluateExpiry(entry, clockAt(iso)).daysRemaining;
    expect(left("2026-03-31T00:00:00Z")).toBe(2);
    expect(left("2026-04-05T00:00:00Z")).toBe(0);
  });
});

describe("parseSuppressions beside patternExemptions", () => {
  test("parses CVE entries the same with and without the key", () => {
    expect(parseSuppressions(VALID + exemptions())).toEqual(
      parseSuppressions(VALID),
    );
  });

  test("is not broken by an invalid exemption", () => {
    const text = VALID + exemptions({ reason: undefined });
    expect(parseSuppressions(text)).toEqual(parseSuppressions(VALID));
  });
});

describe("status met", () => {
  const met = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      suppressions: [
        {
          rule: "environment",
          match: { check: "preview-environment" },
          status: "met",
          reason: "CI boots the app and runs the browser tests",
          proof: { workflow: ".github/workflows/ci.yml", job: "e2e" },
          addedBy: "dan",
          date: "2026-01-01",
          ...over,
        },
      ],
    });

  test("parses the statement and the job that proves it, and never expires", () => {
    const [entry] = parseSuppressions(met());
    expect(entry).toEqual({
      rule: "environment",
      match: { check: "preview-environment" },
      status: "met",
      reason: "CI boots the app and runs the browser tests",
      proof: { workflow: ".github/workflows/ci.yml", job: "e2e" },
      addedBy: "dan",
      date: "2026-01-01",
    });
    expect(evaluateExpiry(entry, clockAt("2040-01-01T00:00:00Z"))).toEqual({
      expired: false,
      daysRemaining: null,
    });
  });

  test("is rejected for checks where the method is the point", () => {
    for (const check of ["lockfile", "tool-versions"])
      expect(errorsOf(met({ match: { check } })).join()).toContain(
        `suppressions[0]: status met is not allowed for check "${check}"`,
      );
  });

  test("is rejected for an unknown check", () => {
    expect(errorsOf(met({ match: { check: "nope" } })).join()).toContain(
      'status met is not allowed for check "nope"',
    );
  });

  test("is rejected for every other rule and for pattern exemptions", () => {
    const match: Record<string, Record<string, string>> = {
      osv: { cve: "CVE-1", package: "a" },
      grype: { cve: "CVE-1", package: "a" },
      entropy: { file: "a", symbol: "b" },
      duplication: { pattern: "a" },
      contract: { class: "c", path: "a" },
    };
    for (const [rule, m] of Object.entries(match))
      expect(errorsOf(met({ rule, match: m }))).toContain(
        'suppressions[0]: status met is only allowed for rule "environment"',
      );
    expect(() =>
      parsePatternExemptions(
        'patternExemptions: [{pattern: a, file: b, snippet: c, status: met, reason: r, addedBy: d, date: "2026-01-01"}]',
      ),
    ).toThrow('status met is only allowed for rule "environment"');
  });

  const scan = {
    rule: "posture",
    match: { path: ".github/workflows/dependency-scan.yml" },
  };

  test("is accepted for the missing dependency scan finding", () => {
    const [entry] = parseSuppressions(met(scan));
    expect(entry).toMatchObject({ ...scan, status: "met" });
    expect(entry.proof).toEqual({
      workflow: ".github/workflows/ci.yml",
      job: "e2e",
    });
  });

  test("is rejected for every other posture finding", () => {
    for (const path of [
      "a",
      "SECURITY.md",
      ".github/workflows/image-scan.yml",
      "./.github/workflows/dependency-scan.yml",
    ])
      expect(errorsOf(met({ rule: "posture", match: { path } }))).toContain(
        'suppressions[0]: status met is allowed for rule "posture" only on match.path ".github/workflows/dependency-scan.yml" (the missing dependency scan)',
      );
  });

  test("asks the dependency scan entry for the same proof and reason", () => {
    for (const [over, message] of [
      [{ proof: undefined }, "proof is required"],
      [{ reason: "one\ntwo" }, "reason must be one line"],
      [{ expires: "2026-04-01" }, "met entries never expire"],
    ] as [Record<string, unknown>, string][])
      expect(errorsOf(met({ ...scan, ...over })).join()).toContain(message);
  });

  test("never suppresses the missing scan finding by itself", () => {
    const finding = { rule: "posture", path: scan.match.path };
    expect(
      findSuppression(parseSuppressions(met(scan)), finding),
    ).toBeUndefined();
  });

  test("needs a one-line reason, a workflow path and a job id, and no expires", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ reason: "one\ntwo" }, "reason must be one line"],
      [{ proof: undefined }, "proof is required"],
      [{ proof: "ci" }, "proof is required"],
      [{ proof: { job: "e2e" } }, "proof.workflow"],
      [{ proof: { workflow: "../ci.yml", job: "e2e" } }, "proof.workflow"],
      [{ proof: { workflow: ".github/workflows/ci.yml" } }, "proof.job"],
      [
        { proof: { workflow: ".github/workflows/ci.yml", job: "a b" } },
        "proof.job",
      ],
      [
        {
          proof: { workflow: ".github/workflows/ci.yml", job: "a", run: "1" },
        },
        "unexpected proof.run",
      ],
      [{ expires: "2026-04-01" }, "met entries never expire"],
    ];
    for (const [over, message] of cases)
      expect(errorsOf(met(over)).join()).toContain(message);
  });

  test("a stray proof key on another entry is still ignored", () => {
    const [entry] = parseSuppressions(
      met({ status: "false_positive", proof: "see ADR-1" }),
    );
    expect(entry).not.toHaveProperty("proof");
  });

  test("never suppresses a finding by itself: its job has to be checked", () => {
    const entries = parseSuppressions(met());
    const finding = { rule: "environment", check: "preview-environment" };
    expect(findSuppression(entries, finding)).toBeUndefined();
    expect(filterFindings(entries, [finding])).toEqual({
      kept: [finding],
      suppressed: [],
      expired: [],
    });
  });

  test("changes nothing for the findings other scans filter", () => {
    const findings = [
      { rule: "osv", cve: "CVE-2024-1234", package: "lodash" },
      { rule: "entropy", file: "src/a.ts", symbol: "doThing" },
      { rule: "posture", path: "SECURITY.md" },
    ];
    const clock = clockAt("2026-02-01T00:00:00Z");
    const without = filterFindings(parseSuppressions(VALID), findings, clock);
    const both = parseSuppressions(VALID).concat(parseSuppressions(met()));
    expect(filterFindings(both, findings, clock)).toEqual(without);
  });
});
