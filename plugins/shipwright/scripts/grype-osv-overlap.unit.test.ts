import { describe, expect, test } from "bun:test";
import { filterGrypeByOsv } from "./grype-osv-overlap.ts";

type Match = Parameters<typeof filterGrypeByOsv>[0]["matches"][number];

function match(
  name: string,
  version: string,
  id: string,
  opts: { type?: string; purl?: string; related?: string[] } = {},
): Match {
  return {
    vulnerability: { id },
    relatedVulnerabilities: (opts.related ?? []).map((r) => ({ id: r })),
    artifact: {
      name,
      version,
      type: opts.type ?? "npm",
      purl: opts.purl ?? `pkg:npm/${name}@${version}`,
    },
  };
}

const goMatch = match("example.com/mod", "v1.0.0", "CVE-2026-0009", {
  type: "go-module",
  purl: "pkg:golang/example.com/mod@v1.0.0",
});

function osv(...packages: [string, string, string?][]) {
  return {
    results: [
      {
        packages: packages.map(([name, version, ecosystem]) => ({
          package: { name, version, ecosystem: ecosystem ?? "npm" },
        })),
      },
    ],
  };
}

function record(
  descriptions: string[],
  opts: { rule?: string; status?: string; fingerprint?: string } = {},
) {
  return {
    fingerprint: opts.fingerprint ?? "security-grype-cve-repo-2026-W01",
    status: opts.status ?? "open",
    detail: {
      rule: opts.rule ?? "grype-cve",
      findings: descriptions.map((description) => ({
        file: "bun.lock",
        line: 0,
        description,
      })),
    },
  };
}

const entry = "CVE-2026-0001 (GHSA-aaaa) left-pad@1.0.0 (fixed in 1.1.0)";

describe("filterGrypeByOsv — readable osv report", () => {
  test("drops npm matches, by type or by purl, and keeps other ecosystems", () => {
    const bunByPurl = match("b", "1.0.0", "CVE-2026-0002", {
      type: "UnknownPackage",
    });
    const report = {
      matches: [match("a", "1.0.0", "CVE-2026-0001"), bunByPurl, goMatch],
      source: { type: "directory" },
    };
    const out = filterGrypeByOsv(report, osv(), { findings: [] });
    expect(out.report).toEqual({
      matches: [goMatch],
      source: { type: "directory" },
    });
    expect(out.dropped).toBe(2);
    expect(out.held).toEqual([]);
  });

  test("holds a still-reported npm entry that osv does not list", () => {
    const prior = { findings: [record([entry])] };
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(["other", "1.0.0"]),
      prior,
    );
    expect(out.held).toEqual([
      {
        fingerprint: "security-grype-cve-repo-2026-W01",
        entries: prior.findings[0].detail.findings,
      },
    ]);
  });

  test("does not hold an entry whose package osv lists at grype's version", () => {
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(["left-pad", "1.0.0"]),
      { findings: [record([entry])] },
    );
    expect(out.held).toEqual([]);
  });

  test("holds when osv lists only another version or another ecosystem", () => {
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(["left-pad", "0.9.0"], ["left-pad", "1.0.0", "PyPI"]),
      { findings: [record([entry])] },
    );
    expect(out.held).toHaveLength(1);
  });

  test("does not hold a fixed entry that grype no longer reports", () => {
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.1.0", "CVE-2026-0500")] },
      osv(),
      { findings: [record([entry])] },
    );
    expect(out.held).toEqual([]);
  });

  test("does not hold an entry grype now reports only as non-npm", () => {
    const out = filterGrypeByOsv(
      {
        matches: [
          match("left-pad", "1.0.0", "CVE-2026-0001", {
            type: "deb",
            purl: "pkg:deb/debian/left-pad@1.0.0",
          }),
        ],
      },
      osv(),
      { findings: [record([entry])] },
    );
    expect(out.held).toEqual([]);
    expect(out.report.matches).toHaveLength(1);
  });

  test("matches the same advisory by alias, for scoped package names", () => {
    const out = filterGrypeByOsv(
      {
        matches: [
          match("@scope/name", "1.0.0", "GHSA-bbbb", {
            purl: "pkg:npm/%40scope/name@1.0.0",
            related: ["CVE-2026-0003"],
          }),
        ],
      },
      osv(),
      {
        findings: [
          record([
            "CVE-2026-0003 (GHSA-cccc) @scope/name@1.0.0 (fixed in 1.0.1, 2.0.0)",
          ]),
          record(["CVE-2026-9999 (ghsa-BBBB) @scope/name@1.0.0 (fixed in 2)"], {
            fingerprint: "second",
          }),
        ],
      },
    );
    expect(out.held.map((h) => h.fingerprint)).toEqual([
      "security-grype-cve-repo-2026-W01",
      "second",
    ]);
  });

  test("reads entries written without a fix version", () => {
    const noFix = "CVE-2026-0001 (GHSA-aaaa) left-pad@1.0.0 (no fix available)";
    const gone = filterGrypeByOsv({ matches: [goMatch] }, osv(), {
      findings: [record([noFix])],
    });
    expect(gone.held).toEqual([]);
    const reported = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(),
      { findings: [record([noFix])] },
    );
    expect(reported.held).toHaveLength(1);
  });

  test("holds an unparseable entry", () => {
    const out = filterGrypeByOsv({ matches: [] }, osv(), {
      findings: [record(["something odd"])],
    });
    expect(out.held[0].entries[0].description).toBe("something odd");
  });

  test("ignores other rules and records that are not open", () => {
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(),
      {
        findings: [
          record([entry], { rule: "image-cve" }),
          record([entry], { status: "resolved" }),
        ],
      },
    );
    expect(out.held).toEqual([]);
  });

  test("reads prior records from a one-time legacy import too", () => {
    const out = filterGrypeByOsv(
      { matches: [match("left-pad", "1.0.0", "CVE-2026-0001")] },
      osv(),
      { findings: [], imported: { findings: [record([entry])] } },
    );
    expect(out.held).toHaveLength(1);
  });
});

describe("filterGrypeByOsv — no readable osv report", () => {
  const report = {
    matches: [match("left-pad", "1.0.0", "CVE-2026-0001"), goMatch],
  };

  for (const [label, value] of [
    ["missing", null],
    ["without a results array", { results: "nope" }],
    ["not an object", "text"],
  ] as const) {
    test(`keeps every match and holds nothing when the report is ${label}`, () => {
      const out = filterGrypeByOsv(report, value, {
        findings: [record([entry, "something odd"])],
      });
      expect(out.report).toEqual(report);
      expect(out.dropped).toBe(0);
      expect(out.held).toEqual([]);
    });
  }
});
