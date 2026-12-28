/**
 * plugins/shipwright/scripts/security-contract-gaps.ts
 *
 * Contract-aware inputs for security-scan: decides which contract findings to
 * record (`posture-security-contract-missing` / `-incomplete`), which checks
 * must be skipped because the contract lacks a key they need, and proposes a
 * starter contract from what can be observed in the repo. The starter is only
 * ever returned as text for a finding's detail; nothing is written to the repo.
 *
 * Self-contained (imports only js-yaml and node:fs/path via security-contract).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import * as yaml from "js-yaml";
import {
  loadSecurityContract,
  type SecurityContract,
} from "./security-contract.ts";

export const RULE_MISSING = "posture-security-contract-missing";
export const RULE_INCOMPLETE = "posture-security-contract-incomplete";

/** Contract keys a check needs; a check whose key is absent is skipped. */
export const CHECK_REQUIREMENTS = [
  {
    key: "auth.public_routes",
    check: "access-control review (public-route exemptions)",
  },
  {
    key: "auth.route_sources",
    check: "access-control review (route enumeration)",
  },
] as const;

export interface ContractGapFinding {
  rule: typeof RULE_MISSING | typeof RULE_INCOMPLETE;
  severity: "low";
  /** `review` for incomplete contracts; missing is informational (`auto` n/a). */
  route?: "review";
  description: string;
  /** Missing-contract findings only: the proposed starter, never written. */
  starter?: string;
  /** Incomplete-contract findings only. */
  missingKeys?: { key: string; limits: string }[];
}

export interface ContractAssessment {
  status: "valid" | "invalid" | "none";
  /** True when the scan runs with best-practice defaults (none or invalid). */
  usingDefaults: boolean;
  findings: ContractGapFinding[];
  /** Checks skipped because a required key is absent, for the scan summary. */
  skippedChecks: string[];
  /** Validation errors for an invalid file, reported as a finding description. */
  errors: string[];
}

// ─── Starter generator ────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  "node_modules",
  "worktrees",
  ".git",
  "dist",
  "build",
  "vendor",
]);
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|py|rb|go|java|kt|cs|php)$/;
const TEST_FILE = /(\.test\.|\.spec\.|_test\.|\/__tests__\/|\/tests?\/)/;
const ROUTE_PATH = /(^|\/)(routes?|controllers?|handlers?|api)(\/|\.[a-z]+$)/i;

const AUTH_HINTS: [RegExp, string][] = [
  [
    /\bbearer\b|authorization['"\]]*\s*[:=,)]|req\.headers\.authorization/i,
    "bearer token",
  ],
  [/\bjwt\b|jsonwebtoken|jwk/i, "JWT"],
  [/x-api-key|api[_-]?key/i, "API key"],
  [/\bsession\b|cookie/i, "session cookie"],
  [/basic\s+auth|basicauth/i, "basic auth"],
];

function walk(
  root: string,
  dir: string,
  out: string[],
  budget: { n: number },
): void {
  if (budget.n <= 0) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(root, full, out, budget);
    else if (st.isFile() && --budget.n >= 0)
      out.push(relative(root, full).split("\\").join("/"));
  }
}

/** Observed route-source globs, each with the apparent auth mechanism of its files. */
export function observeRouteGroups(
  repoDir: string,
): { glob: string; mechanism: string }[] {
  const files: string[] = [];
  walk(repoDir, repoDir, files, { n: 20000 });
  const groups = new Map<string, { exts: Set<string>; hints: Set<string> }>();
  for (const f of files) {
    if (!SOURCE_EXT.test(f) || TEST_FILE.test(`/${f}`) || !ROUTE_PATH.test(f))
      continue;
    const dir = posix.dirname(f);
    const ext = f.slice(f.lastIndexOf(".") + 1);
    const g = groups.get(dir) ?? { exts: new Set(), hints: new Set() };
    g.exts.add(ext);
    try {
      const text = readFileSync(join(repoDir, f), "utf8").slice(0, 200_000);
      for (const [re, label] of AUTH_HINTS)
        if (re.test(text)) g.hints.add(label);
    } catch {
      /* unreadable file: no hint */
    }
    groups.set(dir, g);
  }
  return [...groups.entries()].map(([dir, g]) => ({
    glob: `${dir === "." ? "" : `${dir}/`}**/*.${g.exts.size === 1 ? [...g.exts][0] : `{${[...g.exts].sort().join(",")}}`}`,
    mechanism: g.hints.size ? [...g.hints].sort().join(" / ") : "unknown",
  }));
}

/** Proposed starter contract text, generated from what the patrol can observe. */
export function generateStarterContract(repoDir: string): string {
  const groups = observeRouteGroups(repoDir);
  const mechanisms = [
    ...new Set(groups.map((g) => g.mechanism).filter((m) => m !== "unknown")),
  ];
  const doc = {
    version: 1,
    auth: {
      model: mechanisms.length
        ? mechanisms.join(" / ")
        : "TODO: describe how callers are authenticated",
      default_policy: "deny",
      public_routes: [
        {
          path: "/health",
          reason: "TODO: confirm intentionally public, or remove",
        },
      ],
      route_sources: groups.map((g) => g.glob),
    },
  };
  const header = groups.length
    ? groups
        .map((g) => `# ${g.glob}: apparent auth mechanism: ${g.mechanism}`)
        .join("\n")
    : "# No route sources found: fill in auth.route_sources by hand.";
  return `${header}\n${yaml.dump(doc, { lineWidth: 100 })}`;
}

// ─── Assessment ───────────────────────────────────────────────────────────────

function hasKey(c: SecurityContract, dotted: string): boolean {
  const [section, key] = dotted.split(".") as [string, string];
  const s = c[section];
  return (
    typeof s === "object" &&
    s !== null &&
    (s as Record<string, unknown>)[key] !== undefined
  );
}

/**
 * Evaluate a repo's contract. Never throws on contract content: an invalid file
 * is reported (errors + a missing-style finding) and treated as no contract.
 */
export function assessContract(repoDir: string): ContractAssessment {
  const load = loadSecurityContract(repoDir);
  if (load.status !== "valid" || !load.contract) {
    const invalid = load.status === "invalid";
    return {
      status: load.status,
      usingDefaults: true,
      errors: load.errors,
      skippedChecks: [],
      findings: [
        {
          rule: RULE_MISSING,
          severity: "low",
          description: invalid
            ? `.shipwright/security.yml is invalid and was treated as no contract: ${load.errors.join("; ")}`
            : "No .shipwright/security.yml; scanned against best-practice defaults.",
          starter: generateStarterContract(repoDir),
        },
      ],
    };
  }
  const missing = CHECK_REQUIREMENTS.filter(
    (r) => !hasKey(load.contract as SecurityContract, r.key),
  );
  return {
    status: "valid",
    usingDefaults: false,
    errors: [],
    skippedChecks: missing.map((m) => m.check),
    findings: missing.length
      ? [
          {
            rule: RULE_INCOMPLETE,
            severity: "low",
            route: "review",
            description: `Contract lacks ${missing.map((m) => m.key).join(", ")}.`,
            missingKeys: missing.map((m) => ({ key: m.key, limits: m.check })),
          },
        ]
      : [],
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** `bun security-contract-gaps.ts <repoDir>` — print the assessment as JSON. */
if (import.meta.main) {
  console.log(JSON.stringify(assessContract(process.argv[2] || "."), null, 2));
}
