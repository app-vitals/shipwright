/**
 * plugins/shipwright/scripts/patterns.ts
 *
 * Load, validate and merge pattern files: plugin defaults (`shipwright/<id>`)
 * plus repo patterns in `.shipwright/patterns/*.yml`. Schema and semantics:
 * references/patterns-schema.md.
 *
 * Every validation error names the file and the field. Unknown fields are
 * rejected. Self-contained (imports only js-yaml and node:fs/path) so it runs
 * from the plugin cache install location.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

export const PATTERNS_DIR = ".shipwright/patterns";
export const BASELINES_DIR = `${PATTERNS_DIR}/baselines`;
export const DEFAULT_NAMESPACE = "shipwright";
/** The default pattern files shipped with this plugin. */
export const PLUGIN_DEFAULTS_DIR = join(
  import.meta.dir,
  "../references/patterns",
);

/** Read access to a pattern directory. */
export interface PatternSource {
  /** File names directly in `dir`; empty when it is absent. */
  list(dir: string): string[];
  /** File contents; throws when unreadable. */
  read(path: string): string;
}

const DISK: PatternSource = {
  list: (dir) => (existsSync(dir) ? readdirSync(dir) : []),
  read: (path) => readFileSync(path, "utf8"),
};

/** `detector` settings that also accept one string in place of a list. */
const STRING_OR_LIST_KEYS = new Set(["from", "home", "function"]);
/**
 * `detector` settings holding a list: an `extends` override adds to the
 * default's, unless it names the setting in `detector.replace`.
 */
export const DETECTOR_LIST_KEYS: readonly string[] = [
  "exclude",
  "allow",
  ...STRING_OR_LIST_KEYS,
];

/** Defaults and detector types that no longer ship, kept to explain the error. */
const RETIRED_DEFAULTS: ReadonlySet<unknown> = new Set(
  [
    "authz-in-service",
    "client-factory",
    "constant-time-secrets",
    "default-deny-routes",
    "least-privilege-tokens",
    "no-secrets-in-logs",
  ].map((id) => `${DEFAULT_NAMESPACE}/${id}`),
);
const RETIRED_DETECTOR_TYPES: ReadonlySet<unknown> = new Set([
  "route-auth",
  "secret-comparison",
  "secret-logging",
]);
const RETIRED_HELP =
  "delete this file, its baseline and its patternExemptions entries, or rewrite it as " +
  "a standalone pattern with a supported detector (https://github.com/app-vitals/shipwright/blob/main/docs/migration.md)";

export const KINDS = ["enforce", "exemplar"] as const;
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const ROUTES = ["auto", "review", "hitl"] as const;

export interface Pattern {
  id: string;
  kind: (typeof KINDS)[number];
  description: string;
  canonical_home?: string;
  detector: { type: string; [option: string]: unknown };
  paths: string[];
  /** Globs; the pattern is inert (not applicable) when no repo file matches any. */
  applies_when?: string[];
  severity: (typeof SEVERITIES)[number];
  route: (typeof ROUTES)[number];
  principle?: string;
  baseline: string;
}

/** A pattern as written in a file: `extends`/`disabled` allowed, most fields optional. */
interface PatternFile {
  id: string;
  extends?: string;
  disabled?: string;
  [field: string]: unknown;
}

export interface PatternSet {
  patterns: Pattern[];
  /** Disabled default ids with the reason given. */
  disabled: { id: string; reason: string; file: string }[];
  /** Default ids a repo pattern `extends` (and so replaces), each once. */
  extended: string[];
}

export class PatternError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Invalid patterns:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    this.name = "PatternError";
  }
}

const FIELDS = new Set([
  "id",
  "extends",
  "disabled",
  "kind",
  "description",
  "canonical_home",
  "detector",
  "paths",
  "applies_when",
  "severity",
  "route",
  "principle",
  "baseline",
]);

const ID_RE = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/;

export const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

/** `detector.replace`: list settings this file sets that replace the default's. */
function validateReplace(
  raw: Record<string, unknown>,
  detector: Record<string, unknown>,
  err: (field: string, msg: string) => void,
): void {
  const replace = detector.replace;
  if (replace === undefined) return;
  if (raw.extends === undefined)
    err("detector.replace", "only allowed with extends");
  else if (!Array.isArray(replace))
    err("detector.replace", "must be a list of list setting names");
  else
    replace.forEach((key, i) => {
      const field = `detector.replace[${i}]`;
      if (!DETECTOR_LIST_KEYS.includes(key))
        err(field, `must be one of ${DETECTOR_LIST_KEYS.join(", ")}`);
      else if (detector[key] === undefined)
        err(field, `detector.${key} is not set in this file`);
    });
}

/** Problems caused by a retired default or detector type, each naming it. */
function reportRetired(
  raw: Record<string, unknown>,
  err: (field: string, msg: string) => void,
): void {
  if (RETIRED_DEFAULTS.has(raw.extends))
    err("extends", `${raw.extends} is retired; ${RETIRED_HELP}`);
  if (raw.disabled !== undefined && RETIRED_DEFAULTS.has(raw.id))
    err(
      "id",
      `${raw.id} is retired, so there is nothing to disable; delete this file`,
    );
  const type = isMapping(raw.detector) ? raw.detector.type : undefined;
  if (RETIRED_DETECTOR_TYPES.has(type))
    err("detector.type", `${type} is retired; ${RETIRED_HELP}`);
}

/** Validate a single parsed file. `isDefault` files may use only namespaced ids. */
function validateFile(
  raw: unknown,
  file: string,
  isDefault: boolean,
): { value?: PatternFile; errors: string[] } {
  const errors: string[] = [];
  const err = (field: string, msg: string) =>
    errors.push(`${file}: ${field}: ${msg}`);
  if (!isMapping(raw)) {
    err("(root)", "must be a mapping");
    return { errors };
  }
  // On its own: the rest of such a file was written for what is gone.
  reportRetired(raw, err);
  if (errors.length) return { errors };

  for (const k of Object.keys(raw)) if (!FIELDS.has(k)) err(k, "unknown field");

  const id = raw.id;
  if (!isNonBlank(id) || !ID_RE.test(id)) {
    err("id", "required, lowercase letters, digits and dashes");
  } else if (isDefault && !id.startsWith(`${DEFAULT_NAMESPACE}/`)) {
    err("id", `plugin defaults must be namespaced ${DEFAULT_NAMESPACE}/<id>`);
  } else if (!isDefault && id.includes("/") && !raw.disabled) {
    err(
      "id",
      "repo patterns must not use a namespace; only a disable may name a default",
    );
  }

  if (raw.extends !== undefined) {
    if (!isNonBlank(raw.extends))
      err("extends", "must be a default pattern id");
    else if (!raw.extends.startsWith(`${DEFAULT_NAMESPACE}/`))
      err("extends", `must name a ${DEFAULT_NAMESPACE}/<id> default`);
  }
  if (raw.disabled !== undefined) {
    if (!isNonBlank(raw.disabled))
      err("disabled", "must be a non-empty reason");
    else if (!(isNonBlank(id) && id.startsWith(`${DEFAULT_NAMESPACE}/`)))
      err(
        "disabled",
        `only a ${DEFAULT_NAMESPACE}/<id> default can be disabled`,
      );
    const extra = Object.keys(raw).filter(
      (k) => k !== "id" && k !== "disabled",
    );
    if (extra.length) err(extra[0], "not allowed alongside disabled");
  }

  const partial = raw.extends !== undefined || raw.disabled !== undefined;
  const need = (k: string) => {
    if (raw[k] === undefined && !partial) err(k, "required");
  };
  need("kind");
  need("description");
  need("detector");
  need("paths");
  if (raw.kind !== undefined && !KINDS.includes(raw.kind as never))
    err("kind", `must be one of ${KINDS.join(", ")}`);
  if (raw.description !== undefined && !isNonBlank(raw.description))
    err("description", "must be a non-empty string");
  for (const k of ["canonical_home", "principle", "baseline"])
    if (raw[k] !== undefined && !isNonBlank(raw[k]))
      err(k, "must be a non-empty string");
  if (raw.severity !== undefined && !SEVERITIES.includes(raw.severity as never))
    err("severity", `must be one of ${SEVERITIES.join(", ")}`);
  if (raw.route !== undefined && !ROUTES.includes(raw.route as never))
    err("route", `must be one of ${ROUTES.join(", ")}`);
  if (raw.detector !== undefined) {
    if (!isMapping(raw.detector)) err("detector", "must be a mapping");
    else if (!partial && !isNonBlank(raw.detector.type))
      err("detector.type", "required");
    else if (raw.detector.type !== undefined && !isNonBlank(raw.detector.type))
      err("detector.type", "must be a non-empty string");
    if (isMapping(raw.detector)) validateReplace(raw, raw.detector, err);
  }
  if (raw.paths !== undefined) {
    if (!Array.isArray(raw.paths) || raw.paths.length === 0)
      err("paths", "must be a non-empty list of globs");
    else
      raw.paths.forEach((p, i) => {
        if (!isNonBlank(p)) err(`paths[${i}]`, "must be a non-empty string");
      });
  }
  if (raw.applies_when !== undefined) {
    if (!Array.isArray(raw.applies_when) || raw.applies_when.length === 0)
      err("applies_when", "must be a non-empty list of globs");
    else
      raw.applies_when.forEach((p, i) => {
        if (!isNonBlank(p))
          err(`applies_when[${i}]`, "must be a non-empty string");
      });
  }
  return errors.length ? { errors } : { value: raw as PatternFile, errors };
}

function readYaml(
  source: PatternSource,
  path: string,
): { value?: unknown; error?: string } {
  try {
    return { value: yaml.load(source.read(path)) };
  } catch (e) {
    return {
      error: `${path}: (root): malformed YAML: ${(e as Error).message}`,
    };
  }
}

function listYml(source: PatternSource, dir: string): string[] {
  return source
    .list(dir)
    .filter((f) => f.endsWith(".yml"))
    .sort()
    .map((f) => join(dir, f));
}

function finalize(p: PatternFile): Pattern {
  const q = p as Record<string, unknown>;
  const { extends: _e, disabled: _d, ...rest } = q;
  return {
    severity: "medium",
    route: "review",
    // Full id keeps the namespace (baselines/shipwright/<id>.json) so a default
    // and a same-named repo pattern never share a file. ID_RE restricts ids to
    // [a-z0-9-] segments with at most one "/", so the path cannot escape.
    baseline: `${BASELINES_DIR}/${String(q.id)}.json`,
    ...rest,
  } as Pattern;
}

const asList = (v: unknown): unknown => (typeof v === "string" ? [v] : v);

/**
 * Merge an override's detector over the default's. A list setting adds to the
 * default's list unless `replace` names it; every other setting replaces. A
 * changed `type` gives the other settings a new meaning, so then only `exclude`
 * (file globs in every type) adds. A value of the wrong shape is left as
 * written for the detector to reject.
 */
function mergeDetector(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const { replace, ...merged } = { ...base, ...over };
  const replaced = Array.isArray(replace) ? replace : [];
  const retyped = over.type !== undefined && over.type !== base.type;
  for (const key of DETECTOR_LIST_KEYS) {
    if (replaced.includes(key) || (retyped && key !== "exclude")) continue;
    const orString = STRING_OR_LIST_KEYS.has(key);
    const kept = orString ? asList(base[key]) : base[key];
    const added = orString ? asList(over[key]) : over[key];
    if (!Array.isArray(kept) || !Array.isArray(added)) continue;
    // An empty string-or-list is invalid; adding nothing would hide that.
    if (orString && added.length === 0) continue;
    merged[key] = [...new Set([...kept, ...added])];
  }
  return merged;
}

/**
 * Merge the repo's `extends` override over a default: top-level fields replace,
 * `detector` merges per setting (see `mergeDetector`).
 */
function extendDefault(base: PatternFile, over: PatternFile): PatternFile {
  const merged: Record<string, unknown> = { ...base, ...over, id: over.id };
  if (isMapping(base.detector) && isMapping(over.detector))
    merged.detector = mergeDetector(base.detector, over.detector);
  return merged as PatternFile;
}

/**
 * Load the merged pattern set. `defaultsDir` holds plugin default files
 * (`shipwright/<id>`); the repo's `.shipwright/patterns/*.yml` is read from
 * `repoRoot`, through `source` when given (defaults always come from disk).
 * Throws PatternError listing every problem found.
 */
export function loadPatterns(opts: {
  repoRoot: string;
  defaultsDir?: string;
  source?: PatternSource;
}): PatternSet {
  const source = opts.source ?? DISK;
  const errors: string[] = [];
  const defaults = new Map<string, PatternFile>();
  for (const f of listYml(DISK, opts.defaultsDir ?? "")) {
    const r = readYaml(DISK, f);
    if (r.error) errors.push(r.error);
    const v = r.error ? undefined : validateFile(r.value, f, true);
    if (v) {
      errors.push(...v.errors);
      if (v.value) {
        if (defaults.has(v.value.id))
          errors.push(`${f}: id: duplicate ${v.value.id}`);
        defaults.set(v.value.id, v.value);
      }
    }
  }

  const disabled: PatternSet["disabled"] = [];
  const repo = new Map<string, PatternFile>();
  const seen = new Set<string>();
  for (const f of listYml(source, join(opts.repoRoot, PATTERNS_DIR))) {
    const r = readYaml(source, f);
    if (r.error) {
      errors.push(r.error);
      continue;
    }
    const v = validateFile(r.value, f, false);
    errors.push(...v.errors);
    const p = v.value;
    if (!p) continue;
    if (seen.has(p.id)) {
      errors.push(`${f}: id: duplicate ${p.id}`);
      continue;
    }
    seen.add(p.id);
    if (p.disabled) {
      if (!defaults.has(p.id))
        errors.push(`${f}: id: no default pattern ${p.id} to disable`);
      else disabled.push({ id: p.id, reason: p.disabled, file: f });
      continue;
    }
    if (p.extends) {
      const base = defaults.get(p.extends);
      if (!base) {
        errors.push(`${f}: extends: unknown default ${p.extends}`);
        continue;
      }
      repo.set(p.id, { ...extendDefault(base, p), extends: p.extends });
    } else {
      repo.set(p.id, p);
    }
  }
  if (errors.length) throw new PatternError(errors);

  const extended = new Set<string>();
  for (const p of repo.values()) if (p.extends) extended.add(p.extends);
  // extends replaces its default
  const off = new Set([...disabled.map((d) => d.id), ...extended]);
  const patterns = [
    ...[...defaults.values()].filter((d) => !off.has(d.id)),
    ...repo.values(),
  ].map((p) => {
    return finalize(p);
  });
  return { patterns, disabled, extended: [...extended] };
}

/** True when the pattern has no `applies_when` guard or a repo file matches one. */
export function applicable(files: readonly string[], p: Pattern): boolean {
  const globs = p.applies_when;
  if (!globs) return true;
  const matchers = globs.map((g) => new Bun.Glob(g));
  return files.some((f) => matchers.some((m) => m.match(f)));
}
