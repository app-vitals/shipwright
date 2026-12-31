/**
 * plugins/shipwright/scripts/config-schemas.ts
 *
 * Check the JSON and YAML files Shipwright reads under `.shipwright/` against
 * the JSON Schemas in references/schemas. Run by pattern-check.ts. Files not
 * listed here are ignored. Errors name the file and field, never a value: the
 * output reaches CI logs.
 *
 * The validator implements only the keywords the shipped schemas use, and
 * refuses to load a schema with any other, so no constraint is silently
 * ignored. It is in-repo because plugin scripts run from installs with no
 * node_modules of their own.
 * Self-contained (js-yaml + node:fs/path only).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

export const SCHEMAS_DIR = join(import.meta.dir, "../references/schemas");

export type SchemaName =
  | "suppressions"
  | "principles"
  | "test-readiness-decisions"
  | "security"
  | "branches"
  | "coverage"
  | "ci-escalations"
  | "contract"
  | "pattern"
  | "pattern-baseline"
  | "reliability";

const CONFIG_DIR = ".shipwright";
const PATTERNS = `${CONFIG_DIR}/patterns`;
const BASELINES = `${PATTERNS}/baselines`;

/** Single files by repo path. Pattern files and baselines are listed on disk. */
export const CONFIG_FILES: Record<string, SchemaName> = {
  [`${CONFIG_DIR}/suppressions.yml`]: "suppressions",
  [`${CONFIG_DIR}/principles.yml`]: "principles",
  [`${CONFIG_DIR}/security-principles.yml`]: "principles",
  [`${CONFIG_DIR}/test-readiness-decisions.yml`]: "test-readiness-decisions",
  [`${CONFIG_DIR}/security.yml`]: "security",
  [`${CONFIG_DIR}/branches.json`]: "branches",
  [`${CONFIG_DIR}/coverage.json`]: "coverage",
  [`${CONFIG_DIR}/ci-escalations.json`]: "ci-escalations",
  [`${CONFIG_DIR}/contract.json`]: "contract",
  [`${CONFIG_DIR}/reliability.yml`]: "reliability",
};

export interface FieldError {
  /** e.g. `suppressions[0].match.cve`; `(root)` for the whole document. */
  field: string;
  message: string;
}

export type ConfigError = FieldError & { file: string };

const TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
] as const;
type Type = (typeof TYPES)[number];

export interface Schema {
  $schema?: string;
  title?: string;
  type?: Type | Type[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  minLength?: number;
  minItems?: number;
  minimum?: number;
  maximum?: number;
  allOf?: Schema[];
  anyOf?: Schema[];
  if?: Schema;
  then?: Schema;
  else?: Schema;
}

const KEYWORDS = new Set<string>([
  "$schema",
  "title",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "pattern",
  "minLength",
  "minItems",
  "minimum",
  "maximum",
  "allOf",
  "anyOf",
  "if",
  "then",
  "else",
]);

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Throws when `schema`, at any depth, uses something `validate` ignores. */
export function assertSupportedSchema(schema: unknown, name: string): void {
  const fail = (what: string) => {
    throw new Error(`${name}: unsupported ${what}`);
  };
  if (!isMapping(schema)) {
    fail("non-object subschema");
    return;
  }
  for (const key of Object.keys(schema))
    if (!KEYWORDS.has(key)) fail(`keyword ${key}`);
  const s = schema as Schema;
  for (const t of [s.type ?? []].flat())
    if (!TYPES.includes(t)) fail(`type ${t}`);
  const subschemas = [
    ...Object.values(s.properties ?? {}),
    ...(s.allOf ?? []),
    ...(s.anyOf ?? []),
    ...[s.items, s.if, s.then, s.else].filter((x) => x !== undefined),
    ...(typeof s.additionalProperties === "object"
      ? [s.additionalProperties]
      : []),
  ];
  for (const sub of subschemas) assertSupportedSchema(sub, name);
}

export function loadSchema(name: SchemaName, dir = SCHEMAS_DIR): Schema {
  const file = join(dir, `${name}.schema.json`);
  const schema: unknown = JSON.parse(readFileSync(file, "utf8"));
  assertSupportedSchema(schema, file);
  return schema as Schema;
}

function isType(v: unknown, t: Type): boolean {
  if (t === "null") return v === null;
  if (t === "array") return Array.isArray(v);
  if (t === "object") return isMapping(v);
  if (t === "integer") return Number.isInteger(v);
  return typeof v === t;
}

const child = (field: string, key: string) =>
  field === "" ? key : `${field}.${key}`;

function walk(v: unknown, s: Schema, at: string, out: FieldError[]): void {
  const err = (message: string, field = at) =>
    out.push({ field: field || "(root)", message });
  const types = [s.type ?? []].flat();
  // Nothing else is worth reporting about a value of the wrong type.
  if (types.length && !types.some((t) => isType(v, t))) {
    err(`must be of type ${types.join(" or ")}`);
    return;
  }
  if (s.enum && !s.enum.includes(v)) err(`must be one of ${s.enum.join(", ")}`);
  if (s.const !== undefined && v !== s.const) err(`must be ${s.const}`);

  if (typeof v === "string") {
    if (s.minLength !== undefined && v.length < s.minLength)
      err("must not be empty");
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- s.pattern comes from the JSON Schema files shipped with the plugin, not from the config being checked
    if (s.pattern !== undefined && !new RegExp(s.pattern, "u").test(v))
      err(
        s.pattern === "\\S" ? "must not be blank" : `must match ${s.pattern}`,
      );
  }
  if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum)
      err(`must be at least ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum)
      err(`must be at most ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems)
      err(`must have at least ${s.minItems} item(s)`);
    if (s.items)
      v.forEach((item, i) => {
        walk(item, s.items as Schema, `${at}[${i}]`, out);
      });
  }
  if (isMapping(v)) {
    for (const key of s.required ?? [])
      if (!Object.hasOwn(v, key)) err("is required", child(at, key));
    const props = s.properties ?? {};
    for (const [key, value] of Object.entries(v)) {
      if (Object.hasOwn(props, key))
        walk(value, props[key] as Schema, child(at, key), out);
      else if (s.additionalProperties === false)
        err("unknown field", child(at, key));
      else if (typeof s.additionalProperties === "object")
        walk(value, s.additionalProperties, child(at, key), out);
    }
  }

  for (const sub of s.allOf ?? []) walk(v, sub, at, out);
  const passes = (sub: Schema) => {
    const errors: FieldError[] = [];
    walk(v, sub, at, errors);
    return errors.length === 0;
  };
  if (s.anyOf && !s.anyOf.some(passes))
    err("matches none of the allowed forms");
  if (s.if) {
    const next = passes(s.if) ? s.then : s.else;
    if (next) walk(v, next, at, out);
  }
}

/** Every way `value` breaks `schema`, one per field and message. */
export function validate(value: unknown, schema: Schema): FieldError[] {
  const out: FieldError[] = [];
  walk(value, schema, "", out);
  return [...new Map(out.map((e) => [`${e.field}\0${e.message}`, e])).values()];
}

/**
 * Parse a config file by its extension and validate it. A blank file is `null`,
 * which each schema accepts or not as the file's reader does. Parser messages
 * quote the source, so only the line number is kept.
 */
export function validateText(
  file: string,
  text: string,
  schema: Schema,
): FieldError[] {
  const json = file.endsWith(".json");
  let value: unknown = null;
  if (text.trim() !== "") {
    try {
      value = json ? JSON.parse(text) : yaml.load(text);
    } catch (e) {
      const line = (e as { mark?: { line?: number } }).mark?.line;
      const at = line === undefined ? "" : ` (line ${line + 1})`;
      return [
        {
          field: "(root)",
          message: `not valid ${json ? "JSON" : "YAML"}${at}`,
        },
      ];
    }
  }
  return validate(value, schema);
}

/** The config files present in `repo`, as `[repo path, schema]`. */
function present(repo: string): [string, SchemaName][] {
  const list = (dir: string, recursive = false) =>
    existsSync(join(repo, dir))
      ? (readdirSync(join(repo, dir), { recursive }) as string[]).sort()
      : [];
  return [
    ...Object.entries(CONFIG_FILES).filter(([f]) => existsSync(join(repo, f))),
    ...list(PATTERNS)
      .filter((f) => f.endsWith(".yml"))
      .map((f): [string, SchemaName] => [`${PATTERNS}/${f}`, "pattern"]),
    ...list(BASELINES, true)
      .filter((f) => f.endsWith(".json"))
      .map((f): [string, SchemaName] => [
        `${BASELINES}/${f}`,
        "pattern-baseline",
      ]),
  ];
}

/** Validate every known config file present in `repo`. */
export function checkConfig(repo: string): ConfigError[] {
  return present(repo).flatMap(([file, name]) =>
    validateText(
      file,
      readFileSync(join(repo, file), "utf8"),
      loadSchema(name),
    ).map((e) => ({ file, ...e })),
  );
}
