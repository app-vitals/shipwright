/**
 * plugins/shipwright/scripts/principles.ts
 *
 * Resolve and merge principles config. Precedence, highest first:
 *   1. `.shipwright/<name>.yml`           (merged by id over the base below)
 *   2. `.claude/shipwright/<name>.md`     (deprecated; used in its entirety)
 *   3. plugin default `references/principles.md`
 *
 * YAML shape: `principles:` list. An entry with only `id` + `disabled: <reason>`
 * disables that principle; any other entry overrides the same id field by field
 * or, for a new id, adds a principle. Unlisted principles are inherited.
 * Self-contained (js-yaml + node:fs/path only).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

export const CONFIG_DIR = ".shipwright";
export const LEGACY_DIR = ".claude/shipwright";

export const DOMAINS = [
  "architecture",
  "testing",
  "security",
  "dead_code",
  "todo_debt",
  "docs",
] as const;
export const SEVERITIES = ["low", "medium", "high"] as const;
export const HITL = ["always", "never", "per-finding"] as const;

export interface Principle {
  id: string;
  domain: (typeof DOMAINS)[number];
  severity: (typeof SEVERITIES)[number];
  statement: string;
  detection?: string;
  pr_worthy?: boolean;
  hitl?: (typeof HITL)[number];
}

export interface PrincipleSet {
  principles: Principle[];
  disabled: { id: string; reason: string }[];
}

export class PrinciplesError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Invalid principles:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    this.name = "PrinciplesError";
  }
}

const FIELDS = new Set([
  "id",
  "disabled",
  "domain",
  "severity",
  "statement",
  "detection",
  "pr_worthy",
  "hitl",
]);

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

/** Parse the markdown principles format (plugin default and legacy overrides). */
export function parseMarkdownPrinciples(text: string): Principle[] {
  const out: Principle[] = [];
  const blocks = text.split(/^### `/m).slice(1);
  for (const block of blocks) {
    const m = block.match(/^([^`]+)`\s*\n([\s\S]*)$/);
    if (!m) continue;
    const [, id, body] = m;
    const domain = body.match(/^\*\*Domain:\*\*\s*(\S+)/m)?.[1];
    const severity = body.match(/^\*\*Severity:\*\*\s*(\S+)/m)?.[1];
    // Entries with no Domain/Severity are examples (e.g. the schema template).
    if (!domain || !severity || !DOMAINS.includes(domain as never)) continue;
    // Field lines start with `**Name:**`; only Detection wraps (until a blank line).
    const fields: Record<string, string> = {};
    const statement: string[] = [];
    let cur: string | null = null;
    for (const line of body.split("\n")) {
      const f = line.match(
        /^\*\*(Domain|Severity|Detection|PR-worthy|HITL):\*\*\s*(.*)$/,
      );
      if (f) {
        cur = f[1] === "Detection" ? "Detection" : null;
        fields[f[1]] = f[2];
      } else if (cur && line.trim() !== "" && !/^(---|##)/.test(line)) {
        fields[cur] += ` ${line.trim()}`;
      } else {
        cur = null;
        if (!/^(---|##)/.test(line)) statement.push(line);
      }
    }
    const detection = fields.Detection?.trim();
    const prWorthy = fields["PR-worthy"];
    const hitl = fields.HITL;
    const p: Principle = {
      id,
      domain: domain as Principle["domain"],
      severity: severity as Principle["severity"],
      statement: statement.join("\n").trim(),
    };
    if (detection) p.detection = detection;
    if (prWorthy) p.pr_worthy = prWorthy.startsWith("true");
    if (hitl) p.hitl = hitl.split(/\s/)[0] as Principle["hitl"];
    out.push(p);
  }
  return out;
}

/** Validate a `.shipwright/*.yml` principles file; returns raw entries. */
function validateYaml(
  raw: unknown,
  file: string,
): { entries: Record<string, unknown>[]; errors: string[] } {
  const errors: string[] = [];
  const err = (f: string, msg: string) => errors.push(`${file}: ${f}: ${msg}`);
  if (!isMapping(raw) || !Array.isArray(raw.principles)) {
    err("principles", "required list");
    return { entries: [], errors };
  }
  for (const k of Object.keys(raw))
    if (k !== "principles") err(k, "unknown field");
  const seen = new Set<string>();
  const entries: Record<string, unknown>[] = [];
  raw.principles.forEach((e, i) => {
    const at = `principles[${i}]`;
    if (!isMapping(e)) {
      err(at, "must be a mapping");
      return;
    }
    for (const k of Object.keys(e))
      if (!FIELDS.has(k)) err(`${at}.${k}`, "unknown field");
    if (!isNonBlank(e.id)) {
      err(`${at}.id`, "required");
      return;
    }
    if (seen.has(e.id)) err(`${at}.id`, `duplicate id ${e.id}`);
    seen.add(e.id);
    if (e.disabled !== undefined) {
      if (!isNonBlank(e.disabled))
        err(`${at}.disabled`, "must be a non-empty reason");
      const extra = Object.keys(e).filter(
        (k) => k !== "id" && k !== "disabled",
      );
      if (extra.length)
        err(`${at}.${extra[0]}`, "not allowed alongside disabled");
    }
    if (e.domain !== undefined && !DOMAINS.includes(e.domain as never))
      err(`${at}.domain`, `must be one of ${DOMAINS.join(", ")}`);
    if (e.severity !== undefined && !SEVERITIES.includes(e.severity as never))
      err(`${at}.severity`, `must be one of ${SEVERITIES.join(", ")}`);
    if (e.hitl !== undefined && !HITL.includes(e.hitl as never))
      err(`${at}.hitl`, `must be one of ${HITL.join(", ")}`);
    if (e.pr_worthy !== undefined && typeof e.pr_worthy !== "boolean")
      err(`${at}.pr_worthy`, "must be a boolean");
    for (const k of ["statement", "detection"])
      if (e[k] !== undefined && !isNonBlank(e[k]))
        err(`${at}.${k}`, "must be a non-empty string");
    entries.push(e);
  });
  return { entries, errors };
}

/**
 * Merge override entries onto a base by id: disable removes (and records the
 * reason), an existing id is overridden field by field, a new id is added and
 * must be complete. Disabling an unknown id is an error.
 */
export function mergeById(
  base: Principle[],
  entries: Record<string, unknown>[],
  file: string,
): PrincipleSet {
  const errors: string[] = [];
  const map = new Map(base.map((p) => [p.id, { ...p }]));
  const disabled: PrincipleSet["disabled"] = [];
  for (const e of entries) {
    const id = e.id as string;
    if (e.disabled !== undefined) {
      if (!map.delete(id))
        errors.push(
          `${file}: ${id}: disabled id not found in the base principles`,
        );
      else disabled.push({ id, reason: e.disabled as string });
      continue;
    }
    const cur = map.get(id);
    const { id: _id, ...fields } = e;
    if (cur) map.set(id, { ...cur, ...(fields as Partial<Principle>) });
    else {
      for (const k of ["domain", "severity", "statement"])
        if (fields[k] === undefined)
          errors.push(`${file}: ${id}.${k}: required for a new principle`);
      map.set(id, { id, ...(fields as Omit<Principle, "id">) });
    }
  }
  if (errors.length) throw new PrinciplesError(errors);
  return { principles: [...map.values()], disabled };
}

export type Source = "shipwright" | "legacy" | "default" | "none";

export interface Resolved {
  source: Source;
  /** Path actually read (null for `none`). */
  path: string | null;
  /** Printable notices, e.g. the legacy-path deprecation. */
  notices: string[];
}

/**
 * Pick which file wins for `<name>` (e.g. `principles`, `security-principles`,
 * `test-readiness-decisions`): new `.shipwright/<name>.yml`, then legacy
 * `.claude/shipwright/<name>.md`, then `defaultPath` if given.
 */
export function resolveConfig(
  root: string,
  name: string,
  defaultPath?: string,
): Resolved {
  const next = join(CONFIG_DIR, `${name}.yml`);
  const legacy = join(LEGACY_DIR, `${name}.md`);
  const notices: string[] = [];
  const hasLegacy = existsSync(join(root, legacy));
  if (existsSync(join(root, next))) {
    if (hasLegacy)
      notices.push(
        `Deprecated: ${legacy} is ignored because ${next} exists. Delete ${legacy}.`,
      );
    return { source: "shipwright", path: next, notices };
  }
  if (hasLegacy) {
    notices.push(
      `Deprecated: ${legacy} is read as a fallback. Move it to ${next}.`,
    );
    return { source: "legacy", path: legacy, notices };
  }
  if (defaultPath && existsSync(defaultPath))
    return { source: "default", path: defaultPath, notices };
  return { source: "none", path: null, notices };
}

/** Load the effective principles for a repo, applying precedence and merge by id. */
export function loadPrinciples(
  root: string,
  opts: { name?: string; defaultPath: string },
): PrincipleSet & Resolved {
  const name = opts.name ?? "principles";
  const r = resolveConfig(root, name, opts.defaultPath);
  const readDefault = () =>
    existsSync(opts.defaultPath)
      ? parseMarkdownPrinciples(readFileSync(opts.defaultPath, "utf8"))
      : [];
  if (r.source === "none") return { ...r, principles: [], disabled: [] };
  if (r.source === "default")
    return { ...r, principles: readDefault(), disabled: [] };
  if (r.source === "legacy")
    return {
      ...r,
      principles: parseMarkdownPrinciples(
        readFileSync(join(root, r.path as string), "utf8"),
      ),
      disabled: [],
    };
  const file = r.path as string;
  let raw: unknown;
  try {
    raw = yaml.load(readFileSync(join(root, file), "utf8"));
  } catch (e) {
    throw new PrinciplesError([
      `${file}: (root): malformed YAML: ${(e as Error).message}`,
    ]);
  }
  const { entries, errors } = validateYaml(raw, file);
  if (errors.length) throw new PrinciplesError(errors);
  return { ...r, ...mergeById(readDefault(), entries, file) };
}
