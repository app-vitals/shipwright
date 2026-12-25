/**
 * plugins/shipwright/scripts/security-contract.ts
 *
 * Load and validate `.shipwright/security.yml`, the per-repo security contract.
 * Schema and semantics: references/security-contract-schema.md.
 *
 * Only structural errors fail validation (wrong type for a known key, missing
 * `version`, malformed YAML). Unknown keys and reserved sections are preserved
 * and passed through untouched. Self-contained (imports only js-yaml and
 * node:fs/path) so it runs from the plugin cache install location.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

// ─── Types ────────────────────────────────────────────────────────────────────

export const CONTRACT_PATH = ".shipwright/security.yml";
export const SECURITY_PROSE_PATH = "SECURITY.md";

/** Accepted and preserved in v1; no scan acts on them yet. */
export const RESERVED_SECTIONS = [
  "trust_boundaries",
  "secret_handling",
  "audit_trail",
] as const;

/** Sections a contract should carry; absence is reported, never an error. */
export const RECOMMENDED_SECTIONS = ["auth", "custom_rules"] as const;

export interface PublicRoute {
  path: string;
  reason: string;
  [extension: string]: unknown;
}

export interface AuthSection {
  model?: string;
  default_policy?: string;
  public_routes?: PublicRoute[];
  route_sources?: string[];
  sweep_tests?: string[];
  [extension: string]: unknown;
}

export interface CustomRule {
  id: string;
  description: string;
  severity?: string;
  [extension: string]: unknown;
}

export interface SecurityContract {
  version: number;
  auth?: AuthSection;
  custom_rules?: CustomRule[];
  notes?: string;
  /** Reserved sections and owner extensions ride along as parsed. */
  [extension: string]: unknown;
}

export interface ContractLoad {
  /** `none`: no file. `invalid`: file present but failed validation. */
  status: "valid" | "invalid" | "none";
  contract: SecurityContract | null;
  /** Recommended sections absent from a valid contract. */
  missingRecommended: string[];
  /** Raw `SECURITY.md` prose, or null when the repo has none. */
  securityProse: string | null;
  /** Every validation error; empty unless status is `invalid`. */
  errors: string[];
}

export class SecurityContractError extends Error {
  constructor(public readonly errors: string[]) {
    super(
      `Invalid security contract:\n${errors.map((e) => `  - ${e}`).join("\n")}`,
    );
    this.name = "SecurityContractError";
  }
}

// ─── Validation ───────────────────────────────────────────────────────────────

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

function checkOptionalString(
  m: Record<string, unknown>,
  key: string,
  at: string,
  errors: string[],
): void {
  if (m[key] !== undefined && typeof m[key] !== "string")
    errors.push(`${at}${key}: must be a string`);
}

function checkStringList(
  m: Record<string, unknown>,
  key: string,
  at: string,
  errors: string[],
): void {
  const v = m[key];
  if (v === undefined) return;
  if (!Array.isArray(v)) {
    errors.push(`${at}${key}: must be a list of strings`);
    return;
  }
  v.forEach((item, i) => {
    if (typeof item !== "string")
      errors.push(`${at}${key}[${i}]: must be a string`);
  });
}

function checkAuth(auth: unknown, errors: string[]): void {
  if (!isMapping(auth)) {
    errors.push("auth: must be a mapping");
    return;
  }
  checkOptionalString(auth, "model", "auth.", errors);
  checkOptionalString(auth, "default_policy", "auth.", errors);
  checkStringList(auth, "route_sources", "auth.", errors);
  checkStringList(auth, "sweep_tests", "auth.", errors);
  const routes = auth.public_routes;
  if (routes === undefined) return;
  if (!Array.isArray(routes)) {
    errors.push("auth.public_routes: must be a list");
    return;
  }
  routes.forEach((r, i) => {
    const at = `auth.public_routes[${i}]`;
    if (!isMapping(r)) {
      errors.push(`${at}: must be a mapping`);
      return;
    }
    if (!isNonBlank(r.path))
      errors.push(`${at}.path: required and must be a non-empty string`);
    if (!isNonBlank(r.reason))
      errors.push(`${at}.reason: required and must be a non-empty string`);
  });
}

function checkCustomRules(rules: unknown, errors: string[]): void {
  if (!Array.isArray(rules)) {
    errors.push("custom_rules: must be a list");
    return;
  }
  rules.forEach((r, i) => {
    const at = `custom_rules[${i}]`;
    if (!isMapping(r)) {
      errors.push(`${at}: must be a mapping`);
      return;
    }
    if (!isNonBlank(r.id))
      errors.push(`${at}.id: required and must be a non-empty string`);
    if (!isNonBlank(r.description))
      errors.push(`${at}.description: required and must be a non-empty string`);
    checkOptionalString(r, "severity", `${at}.`, errors);
  });
}

function checkSastOverrides(v: unknown, errors: string[]): void {
  if (v === undefined) return;
  if (!isMapping(v)) {
    errors.push(
      "sast_class_overrides: must be a mapping of rule id to class id",
    );
    return;
  }
  for (const [rule, cls] of Object.entries(v))
    if (!isNonBlank(cls))
      errors.push(`sast_class_overrides.${rule}: must be a non-empty class id`);
}

/**
 * Parse and validate contract YAML. Throws SecurityContractError listing every
 * structural problem. The returned object is the parsed document, unknown keys
 * and reserved sections included.
 */
export function parseSecurityContract(text: string): SecurityContract {
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch (e) {
    throw new SecurityContractError([
      `YAML parse error: ${(e as Error).message}`,
    ]);
  }
  if (!isMapping(doc))
    throw new SecurityContractError([
      "document: must be a mapping with a `version` key",
    ]);

  const errors: string[] = [];
  if (doc.version === undefined) errors.push("version: required");
  else if (!Number.isInteger(doc.version) || (doc.version as number) < 1)
    errors.push("version: must be a positive integer");
  if (doc.auth !== undefined) checkAuth(doc.auth, errors);
  if (doc.custom_rules !== undefined)
    checkCustomRules(doc.custom_rules, errors);
  checkStringList(doc, "precision_opt_in", "", errors);
  checkSastOverrides(doc.sast_class_overrides, errors);
  checkOptionalString(doc, "notes", "", errors);

  if (errors.length > 0) throw new SecurityContractError(errors);
  return doc as SecurityContract;
}

/** Recommended sections the contract does not define. */
export function missingRecommendedSections(c: SecurityContract): string[] {
  return RECOMMENDED_SECTIONS.filter((s) => c[s] === undefined);
}

// ─── Load ─────────────────────────────────────────────────────────────────────

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Load a repo's contract plus its `SECURITY.md` prose. Never throws on content:
 * a missing file is `none`, an invalid one is `invalid` with its errors, so a
 * scan can report the problem and carry on as if there were no contract.
 */
export function loadSecurityContract(repoDir: string): ContractLoad {
  return loadSecurityContractWith((rel) => readIfExists(join(repoDir, rel)));
}

/**
 * The loader behind `loadSecurityContract`, over any read-by-relative-path
 * source (null when absent). Lets a checkout reader, such as the readiness
 * scorer's, apply the exact same validation as the patrol.
 */
export function loadSecurityContractWith(
  read: (relPath: string) => string | null,
): ContractLoad {
  const securityProse = read(SECURITY_PROSE_PATH);
  const text = read(CONTRACT_PATH);
  if (text === null)
    return {
      status: "none",
      contract: null,
      missingRecommended: [],
      securityProse,
      errors: [],
    };
  try {
    const contract = parseSecurityContract(text);
    return {
      status: "valid",
      contract,
      missingRecommended: missingRecommendedSections(contract),
      securityProse,
      errors: [],
    };
  } catch (e) {
    return {
      status: "invalid",
      contract: null,
      missingRecommended: [],
      securityProse,
      errors:
        e instanceof SecurityContractError ? e.errors : [(e as Error).message],
    };
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** `bun security-contract.ts [path]` — validate; exit 0 valid or absent, 1 invalid. */
if (import.meta.main) {
  const file = process.argv[2] ?? CONTRACT_PATH;
  const text = readIfExists(file);
  if (text === null) {
    console.log(JSON.stringify({ file, status: "none" }));
    process.exit(0);
  }
  try {
    const c = parseSecurityContract(text);
    console.log(
      JSON.stringify({
        file,
        status: "valid",
        missingRecommended: missingRecommendedSections(c),
      }),
    );
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
