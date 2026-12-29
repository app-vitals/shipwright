/**
 * plugins/shipwright/scripts/security-access-control.ts
 *
 * Contract-driven access-control review inputs for security-scan Step 4.
 * Route enumeration cannot be fully mechanical across frameworks, so this
 * script does the deterministic parts only:
 *   - finds the route-source files (contract `auth.route_sources`, else discovered),
 *   - lists candidate route declarations per file (a best-effort hint for the
 *     model, not a verdict),
 *   - decides the sweep-coverage findings, custom access-control rule
 *     prompts, severity and fix options,
 *   - verifies a claimed finding against the file before it is recorded.
 * The model reads each route file against the contract and decides which
 * candidates are `access-control-undeclared-route`; every claim then goes
 * through `verifyRouteClaim`.
 *
 * Self-contained (imports js-yaml, node:fs/path, and sibling scripts).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import * as yaml from "js-yaml";
import { observeRouteGroups } from "./security-contract-gaps.ts";
import {
  loadSecurityContract,
  type SecurityContract,
} from "./security-contract.ts";

export const RULE_UNDECLARED = "access-control-undeclared-route";
export const RULE_SWEEP_MISSING = "access-control-sweep-missing";
export const RULE_CUSTOM = "access-control-custom-rule";
/** Legacy id kept for existing findings and suppressions; see SKILL.md Step 4. */
export const LEGACY_RULE = "authz-missing-check";
export const CLASS_ID = "access-control-gap";

export interface FixOption {
  id: string;
  description: string;
  route: "auto" | "review" | "plan";
}

export interface RouteCandidate {
  file: string;
  line: number;
  method: string;
  path: string;
}

export interface AccessControlFinding {
  rule: string;
  class: string;
  severity: "high" | "medium";
  file: string;
  route?: string;
  evidence: string;
  fixOptions: FixOption[];
  recommended: string;
  /** `review` for model-judged findings; never `auto` unless the option is mechanical. */
  routedAs: "auto" | "review" | "plan";
}

export interface CustomRulePrompt {
  id: string;
  description: string;
  severity: "high" | "medium";
  prompt: string;
}

export interface AccessControlReview {
  contractStatus: "valid" | "invalid" | "none";
  /** True when no auth model is declared, so defaults (deny unless public) apply. */
  defaultsOnly: boolean;
  severity: "high" | "medium";
  defaultPolicy: string;
  routeSources: string[];
  routeFiles: string[];
  candidates: RouteCandidate[];
  publicRoutes: { path: string; reason: string }[];
  /** Findings this script can decide without the model. */
  findings: AccessControlFinding[];
  /** Free-text review prompts from owner custom rules that target access control. */
  customRulePrompts: CustomRulePrompt[];
  /** Set when no sweep tests are listed: a fix option to propose, not a finding. */
  sweepAdoptionProposal: FixOption | null;
}

// ─── Catalog ──────────────────────────────────────────────────────────────────

const CATALOG_PATH = join(
  dirname(new URL(import.meta.url).pathname),
  "..",
  "references",
  "security-class-catalog.yml",
);

interface CatalogClass {
  id: string;
  fix_options: FixOption[];
}

/** Fix options of the access-control class, read from the catalog (single source). */
export function accessControlFixOptions(
  catalogPath = CATALOG_PATH,
): FixOption[] {
  const cat = yaml.load(readFileSync(catalogPath, "utf8")) as {
    classes: CatalogClass[];
  };
  const cls = cat.classes.find((c) => c.id === CLASS_ID);
  return cls ? cls.fix_options : [];
}

const SWEEP_OPTION: FixOption = {
  id: "adopt-auth-sweep-test",
  description:
    "Add a test that enumerates every route and asserts an unauthenticated call is rejected unless the route is declared public.",
  route: "plan",
};

// ─── Route enumeration (best effort, framework neutral) ───────────────────────

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|py|rb|go|java|kt|cs|php)$/;
const JS_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /(\.test\.|\.spec\.|_test\.|\/__tests__\/|\/tests?\/)/;
const SKIP_DIRS = new Set([
  "node_modules",
  "worktrees",
  ".git",
  "dist",
  "build",
  "vendor",
]);

const METHODS = "get|post|put|patch|delete|head|options|all|any";
const ROUTE_PATTERNS: RegExp[] = [
  // router.get("/x", ...), app.post('/x', ...)
  new RegExp(`\\.(${METHODS})\\s*\\(\\s*[\`'"]([^\`'"]+)[\`'"]`, "gi"),
  // @Get("/x"), @GetMapping("/x"), @app.get("/x")
  new RegExp(
    `@(?:\\w+\\.)?(${METHODS})(?:Mapping)?\\s*\\(\\s*[\`'"]([^\`'"]*)[\`'"]`,
    "gi",
  ),
  // @app.route("/x"), r.HandleFunc("/x", ...)
  /(?:route|HandleFunc|Handle)\s*\(\s*[`'"]([^`'"]+)[`'"]/gi,
];

function walkFiles(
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
    if (st.isDirectory()) walkFiles(root, full, out, budget);
    else if (st.isFile() && --budget.n >= 0)
      out.push(relative(root, full).split("\\").join("/"));
  }
}

function listFiles(repoDir: string): string[] {
  const files: string[] = [];
  walkFiles(repoDir, repoDir, files, { n: 20000 });
  return files;
}

function matchGlobs(files: string[], globs: string[]): string[] {
  const compiled = globs.map((g) => new Bun.Glob(g));
  return files.filter((f) => compiled.some((g) => g.match(f)));
}

/** Route-source files: the contract globs, else files under discovered route directories. */
export function resolveRouteFiles(
  repoDir: string,
  files: string[],
  declared: string[] | undefined,
): { sources: string[]; routeFiles: string[] } {
  const sources = declared?.length
    ? declared
    : observeRouteGroups(repoDir).map((g) => g.glob);
  const routeFiles = matchGlobs(files, sources).filter(
    (f) => SOURCE_EXT.test(f) && !TEST_FILE.test(`/${f}`),
  );
  return { sources, routeFiles };
}

/** Candidate route declarations in one file. A hint for the model, never a verdict. */
export function extractRouteCandidates(
  file: string,
  text: string,
): RouteCandidate[] {
  const out: RouteCandidate[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const re of ROUTE_PATTERNS) {
      re.lastIndex = 0;
      for (let m = re.exec(line); m; m = re.exec(line)) {
        const hasMethod = m.length === 3;
        const path = hasMethod ? (m[2] as string) : (m[1] as string);
        if (!path.startsWith("/") && path !== "") continue;
        out.push({
          file,
          line: i + 1,
          method: hasMethod ? (m[1] as string).toUpperCase() : "ANY",
          path: path || "/",
        });
      }
    }
  });
  return out;
}

// ─── Public routes, sweep coverage, custom rules ──────────────────────────────

/** Normalise a route path for comparison: no trailing slash, `:id`/`{id}` params collapsed. */
export function normaliseRoutePath(p: string): string {
  return (
    p
      .trim()
      .replace(/\/+$/, "")
      .replace(/:[A-Za-z_]\w*|\{[^}]+\}|<[^>]+>/g, ":p") || "/"
  );
}

/** True when `path` is covered by a public route (exact, or a `/*` / `/**` prefix entry). */
export function isDeclaredPublic(
  path: string,
  publicRoutes: { path: string }[],
): boolean {
  const n = normaliseRoutePath(path);
  return publicRoutes.some((r) => {
    const raw = r.path.trim();
    if (/\/\*{1,2}$/.test(raw)) {
      const prefix = normaliseRoutePath(raw.replace(/\/\*{1,2}$/, ""));
      return n === prefix || n.startsWith(`${prefix}/`);
    }
    return normaliseRoutePath(raw) === n;
  });
}

const SPECIFIER = /[`'"]([^`'"\n]+)[`'"]/g;

function stripSourceExt(p: string): string {
  return p.replace(SOURCE_EXT, "");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when sweep file `sweep` (text `text`) names route module `mod` by path:
 * a quoted specifier that resolves to the module (relative to the sweep file, or
 * repo-relative; extension optional; a directory names its `index` module), the
 * repo-relative path written unquoted, or a dotted module path
 * (`app.handlers.accounts`). Never by basename alone, so
 * same-named modules in different directories stay distinct.
 *
 * JS/TS modules are stricter. A one-word name (`app`, or `users` for
 * `users/index.ts`) turns up in ordinary code and route strings, so only a
 * relative specifier (`./app`) or the full filename names it. They have no
 * dotted form either: `app.routes` is property access.
 */
export function sweepNamesModule(
  sweep: string,
  text: string,
  mod: string,
): boolean {
  const modNoExt = stripSourceExt(mod);
  const js = JS_EXT.test(mod);
  const oneWord = (p: string) => js && !p.includes("/");
  const targets = new Set([mod, modNoExt]);
  const dir = posix.dirname(mod);
  // A bare "." or ".." is too common to name a root index (`join(dir, "..")`).
  if (posix.basename(modNoExt) === "index" && !(js && dir === "."))
    targets.add(dir);
  SPECIFIER.lastIndex = 0;
  for (let m = SPECIFIER.exec(text); m; m = SPECIFIER.exec(text)) {
    const spec = (m[1] as string).trim();
    if (!spec) continue;
    const resolved = spec.startsWith(".")
      ? posix.normalize(posix.join(posix.dirname(sweep), spec))
      : posix.normalize(spec.replace(/^\/+/, ""));
    const clean = resolved.replace(/\/+$/, "");
    const named = [clean, stripSourceExt(clean)].some(
      (c) =>
        targets.has(c) && (spec.startsWith(".") || c === mod || !oneWord(c)),
    );
    if (named) return true;
  }
  // Repo-relative path written unquoted (a comment, a table), path-bounded.
  const written = escapeRe(oneWord(modNoExt) ? mod : modNoExt);
  if (new RegExp(`(?<![\\w./-])${written}(?![\\w/-])`).test(text)) return true;
  if (js) return false;
  const dotted = modNoExt.split("/").join(".");
  return new RegExp(`(?<![\\w.])${escapeRe(dotted)}(?![\\w])`).test(text);
}

/**
 * Route modules with no sweep test beside them. A module is covered when a file
 * matching a `sweep_tests` glob sits in the same directory, or its text names the
 * module by path (see `sweepNamesModule`).
 */
export function modulesWithoutSweep(
  repoDir: string,
  routeFiles: string[],
  sweepGlobs: string[],
  files: string[],
): string[] {
  const sweepFiles = matchGlobs(files, sweepGlobs);
  const sweepText = new Map<string, string>();
  for (const f of sweepFiles) {
    try {
      sweepText.set(
        f,
        readFileSync(join(repoDir, f), "utf8").slice(0, 400_000),
      );
    } catch {
      sweepText.set(f, "");
    }
  }
  return routeFiles.filter((mod) => {
    const dir = posix.dirname(mod);
    return !sweepFiles.some(
      (s) =>
        posix.dirname(s) === dir ||
        sweepNamesModule(s, sweepText.get(s) ?? "", mod),
    );
  });
}

/**
 * The `modules` a route sweep test declared in the contract covers. Empty when
 * there is no valid contract or it lists no `sweep_tests`. Also read by
 * pattern-check, whose route rule does not report a covered file.
 */
export function sweepCoveredModules(
  repoDir: string,
  modules: string[],
): Set<string> {
  const load = loadSecurityContract(repoDir);
  const globs =
    load.status === "valid" ? (load.contract?.auth?.sweep_tests ?? []) : [];
  if (globs.length === 0) return new Set();
  const uncovered = new Set(
    modulesWithoutSweep(repoDir, modules, globs, listFiles(repoDir)),
  );
  return new Set(modules.filter((m) => !uncovered.has(m)));
}

const ACCESS_WORDS =
  /\b(auth(?:n|z|entication|orization|orisation)?|access[- ]control|permissions?|roles?|privileges?|routes?|endpoints?|public|unauthenticated|acl|rbac|owner(?:ship)?|tenants?)\b/i;

/** Owner custom rules that target access control become free-text review prompts. */
export function customRulePrompts(
  contract: SecurityContract | null,
  severity: "high" | "medium",
): CustomRulePrompt[] {
  if (!contract?.custom_rules) return [];
  return contract.custom_rules
    .filter((r) => ACCESS_WORDS.test(`${r.id} ${r.description}`))
    .map((r) => ({
      id: r.id,
      description: r.description,
      severity,
      prompt: `Review the route-source files against this owner rule and report each violation with file and route evidence: ${r.description}`,
    }));
}

// ─── Review ───────────────────────────────────────────────────────────────────

/**
 * Assemble the access-control review for a repo. Severity is high only when the
 * contract declares the auth model, otherwise medium (catalog severity policy).
 */
export function reviewAccessControl(repoDir: string): AccessControlReview {
  const load = loadSecurityContract(repoDir);
  const contract =
    load.status === "valid" ? (load.contract as SecurityContract) : null;
  const auth = (contract?.auth ?? {}) as {
    model?: string;
    default_policy?: string;
    public_routes?: { path: string; reason: string }[];
    route_sources?: string[];
    sweep_tests?: string[];
  };
  const defaultsOnly = !(typeof auth.model === "string" && auth.model.trim());
  const severity: "high" | "medium" = defaultsOnly ? "medium" : "high";
  const files = listFiles(repoDir);
  const { sources, routeFiles } = resolveRouteFiles(
    repoDir,
    files,
    auth.route_sources,
  );

  const candidates: RouteCandidate[] = [];
  for (const f of routeFiles) {
    try {
      candidates.push(
        ...extractRouteCandidates(
          f,
          readFileSync(join(repoDir, f), "utf8").slice(0, 400_000),
        ),
      );
    } catch {
      /* unreadable file: skipped */
    }
  }

  const publicRoutes = auth.public_routes ?? [];
  const findings: AccessControlFinding[] = [];

  let sweepAdoptionProposal: FixOption | null = null;
  const sweepGlobs = auth.sweep_tests ?? [];
  if (sweepGlobs.length === 0) {
    sweepAdoptionProposal = SWEEP_OPTION;
  } else {
    for (const mod of modulesWithoutSweep(
      repoDir,
      routeFiles,
      sweepGlobs,
      files,
    )) {
      findings.push({
        rule: RULE_SWEEP_MISSING,
        class: CLASS_ID,
        severity,
        file: mod,
        evidence: `Route module ${mod} has no sweep test beside it (sweep_tests: ${sweepGlobs.join(", ")})`,
        fixOptions: [SWEEP_OPTION],
        recommended: SWEEP_OPTION.id,
        routedAs: "plan",
      });
    }
  }

  return {
    contractStatus: load.status,
    defaultsOnly,
    severity,
    defaultPolicy: auth.default_policy ?? "deny",
    routeSources: sources,
    routeFiles,
    candidates,
    publicRoutes,
    findings,
    customRulePrompts: customRulePrompts(contract, severity),
    sweepAdoptionProposal,
  };
}

// ─── Pre-filing verification ──────────────────────────────────────────────────

export interface RouteClaim {
  file: string;
  /** Route path as written in the source. */
  route: string;
  line?: number;
}

export interface Verification {
  ok: boolean;
  reason: string;
}

/**
 * Verify a claimed `access-control-undeclared-route` against the file: the file
 * is a route source, the route is declared in it (at the claimed line when given),
 * and the route is not listed in `auth.public_routes`. A claim failing any check is
 * dropped, never recorded.
 */
export function verifyRouteClaim(
  repoDir: string,
  claim: RouteClaim,
): Verification {
  const load = loadSecurityContract(repoDir);
  const contract =
    load.status === "valid" ? (load.contract as SecurityContract) : null;
  const auth = (contract?.auth ?? {}) as {
    public_routes?: { path: string }[];
    route_sources?: string[];
  };
  const files = listFiles(repoDir);
  const { routeFiles } = resolveRouteFiles(repoDir, files, auth.route_sources);
  if (!routeFiles.includes(claim.file))
    return { ok: false, reason: `${claim.file} is not a route-source file` };
  let text: string;
  try {
    text = readFileSync(join(repoDir, claim.file), "utf8");
  } catch {
    return { ok: false, reason: `${claim.file} is unreadable` };
  }
  const hits = extractRouteCandidates(claim.file, text).filter(
    (c) => normaliseRoutePath(c.path) === normaliseRoutePath(claim.route),
  );
  if (hits.length === 0)
    return {
      ok: false,
      reason: `route ${claim.route} is not declared in ${claim.file}`,
    };
  if (claim.line !== undefined && !hits.some((h) => h.line === claim.line))
    return {
      ok: false,
      reason: `route ${claim.route} is not declared at ${claim.file}:${claim.line}`,
    };
  if (isDeclaredPublic(claim.route, auth.public_routes ?? []))
    return { ok: false, reason: `route ${claim.route} is declared public` };
  return {
    ok: true,
    reason: "route is declared in the file and neither covered nor public",
  };
}

/** Build the finding for a verified undeclared-route claim. */
export function undeclaredRouteFinding(
  review: Pick<AccessControlReview, "severity">,
  claim: RouteClaim,
  evidence: string,
  catalogPath = CATALOG_PATH,
): AccessControlFinding {
  return {
    rule: RULE_UNDECLARED,
    class: CLASS_ID,
    severity: review.severity,
    file: claim.file,
    route: claim.route,
    evidence,
    fixOptions: accessControlFixOptions(catalogPath),
    recommended: "add-missing-check",
    routedAs: "review",
  };
}

/** Build the review-routed finding for a violation of an owner access-control rule. */
export function customRuleFinding(
  prompt: CustomRulePrompt,
  file: string,
  evidence: string,
  route?: string,
  catalogPath = CATALOG_PATH,
): AccessControlFinding {
  return {
    rule: RULE_CUSTOM,
    class: CLASS_ID,
    severity: prompt.severity,
    file,
    route,
    evidence: `${prompt.id}: ${evidence}`,
    fixOptions: accessControlFixOptions(catalogPath),
    recommended: "add-missing-check",
    routedAs: "review",
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/**
 * `bun security-access-control.ts <repoDir>` prints the review as JSON.
 * `bun security-access-control.ts --verify <repoDir> <file> <route> [line]` prints a verdict.
 */
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--verify") {
    const [, dir, file, route, line] = args;
    const v = verifyRouteClaim(dir || ".", {
      file: file ?? "",
      route: route ?? "",
      line: line ? Number(line) : undefined,
    });
    console.log(JSON.stringify(v));
    process.exit(v.ok ? 0 : 1);
  }
  console.log(JSON.stringify(reviewAccessControl(args[0] || "."), null, 2));
}
