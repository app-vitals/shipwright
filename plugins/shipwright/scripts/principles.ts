/**
 * plugins/shipwright/scripts/principles.ts
 *
 * Resolve and merge principles config. Precedence, highest first:
 *   1. `.shipwright/<name>.yml`           (merged by id over the base below)
 *   2. `<legacy-dir>/<name>.md`           (deprecated; used in its entirety;
 *      `.claude/shipwright` by default, `.codex/shipwright` for Codex)
 *   3. plugin default `references/principles.yml` (a `--default` path ending
 *      `.md` is still read as markdown, a deprecated format)
 *
 * YAML shape: `principles:` list. An entry with only `id` + `disabled: <reason>`
 * disables that principle; any other entry overrides the same id field by field
 * or, for a new id, adds a principle. Unlisted principles are inherited.
 * Self-contained (js-yaml + node:fs/path only).
 *
 * CLI (prints JSON; exit 1 with the errors on invalid config):
 *   bun principles.ts [--name <name>] [--default <path>] [--legacy-dir <dir>] [root] [--entropy]
 *     -> { source, path, notices, principles, disabled }
 *     `--name` defaults to `principles`; `--default` to the plugin's
 *     `references/principles.yml`; `--legacy-dir` (repo-relative) to
 *     `.claude/shipwright`. `--entropy` leaves out the default security entries
 *     (review and security-scan own them) and lists their ids in
 *     `ownedBySecurity`.
 *   bun principles.ts --decisions [--legacy-dir <dir>] [root]
 *     -> { source, path, notices, decisions, skipped }
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  rationale?: string;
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
  "rationale",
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
  // A bare `principles:` followed only by comments (the `--init` seed shape)
  // parses to null and means no overrides.
  if (isMapping(raw) && raw.principles == null) raw.principles = [];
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
    for (const k of ["statement", "detection", "rationale"])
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
 * `<legacyDir>/<name>.md`, then `defaultPath` if given. `legacyDir` is the
 * target's config dir (`.claude/shipwright` default, `.codex/shipwright`).
 */
export function resolveConfig(
  root: string,
  name: string,
  defaultPath?: string,
  legacyDir: string = LEGACY_DIR,
): Resolved {
  return resolveConfigWith(
    (rel) => existsSync(join(root, rel)),
    name,
    defaultPath,
    legacyDir,
  );
}

/** `resolveConfig` over any repo-relative existence check (e.g. a git ref). */
function resolveConfigWith(
  exists: (relPath: string) => boolean,
  name: string,
  defaultPath?: string,
  legacyDir: string = LEGACY_DIR,
): Resolved {
  const next = join(CONFIG_DIR, `${name}.yml`);
  const legacy = join(legacyDir, `${name}.md`);
  const notices: string[] = [];
  const hasLegacy = exists(legacy);
  if (exists(next)) {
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

/**
 * Read a plugin-default principles file: YAML (`.yml`/`.yaml`, the current
 * format) or markdown (deprecated). A missing file yields no principles.
 */
export function readDefaultPrinciples(path: string): Principle[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  if (!/\.ya?ml$/.test(path)) return parseMarkdownPrinciples(text);
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch (e) {
    throw new PrinciplesError([
      `${path}: (root): malformed YAML: ${(e as Error).message}`,
    ]);
  }
  const { entries, errors } = validateYaml(raw, path);
  if (errors.length) throw new PrinciplesError(errors);
  if (entries.some((e) => e.disabled !== undefined))
    throw new PrinciplesError([`${path}: disabled: not allowed in a default`]);
  return mergeById([], entries, path).principles;
}

export interface LoadOptions {
  name?: string;
  defaultPath: string;
  legacyDir?: string;
}

/** Load the effective principles for a repo, applying precedence and merge by id. */
export function loadPrinciples(
  root: string,
  opts: LoadOptions,
): PrincipleSet & Resolved {
  return loadPrinciplesWith((rel) => {
    const path = join(root, rel);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }, opts);
}

/**
 * The loader behind `loadPrinciples`, over any read-by-relative-path source
 * (null when absent), so a review can resolve a repo's overrides from the base
 * branch instead of the checkout.
 */
export function loadPrinciplesWith(
  read: (relPath: string) => string | null,
  opts: LoadOptions,
): PrincipleSet & Resolved {
  const name = opts.name ?? "principles";
  const r = resolveConfigWith(
    (rel) => read(rel) !== null,
    name,
    opts.defaultPath,
    opts.legacyDir,
  );
  const readDefault = () => readDefaultPrinciples(opts.defaultPath);
  if (r.source === "none") return { ...r, principles: [], disabled: [] };
  if (r.source === "default")
    return { ...r, principles: readDefault(), disabled: [] };
  if (r.source === "legacy")
    return {
      ...r,
      principles: parseMarkdownPrinciples(read(r.path as string) ?? ""),
      disabled: [],
    };
  const file = r.path as string;
  let raw: unknown;
  try {
    raw = yaml.load(read(file) ?? "");
  } catch (e) {
    throw new PrinciplesError([
      `${file}: (root): malformed YAML: ${(e as Error).message}`,
    ]);
  }
  const { entries, errors } = validateYaml(raw, file);
  if (errors.length) throw new PrinciplesError(errors);
  return { ...r, ...mergeById(readDefault(), entries, file) };
}

/**
 * Split off the entries entropy-scan must not file: the plugin's own security
 * entries, which review and security-scan ask as questions. A security entry a
 * repo added itself is not in their default list, so entropy-scan keeps it.
 */
export function splitSecurityOwned(
  principles: Principle[],
  defaults: Principle[],
): { principles: Principle[]; ownedBySecurity: string[] } {
  const owned = new Set(
    defaults.filter((p) => p.domain === "security").map((p) => p.id),
  );
  return {
    principles: principles.filter((p) => !owned.has(p.id)),
    ownedBySecurity: principles.filter((p) => owned.has(p.id)).map((p) => p.id),
  };
}

export interface Decision {
  name: string;
  item: string;
  decision: string;
  rationale?: string;
  revisit?: string;
}

const DECISION_FIELDS = ["name", "item", "decision", "rationale", "revisit"];

/**
 * Parse `.shipwright/test-readiness-decisions.yml`: a `decisions:` list of
 * `{ name, item, decision, rationale?, revisit? }`. Defensive per the
 * decisions-registry contract: an entry that can't be interpreted is skipped
 * (and named in `skipped`) rather than failing the load. A file that is not
 * YAML or has no `decisions:` list is an error.
 */
export function parseYamlDecisions(
  text: string,
  file: string,
): { decisions: Decision[]; skipped: string[] } {
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch (e) {
    throw new PrinciplesError([
      `${file}: (root): malformed YAML: ${(e as Error).message}`,
    ]);
  }
  // A bare `decisions:` (no entries yet) is an empty registry.
  if (isMapping(raw) && raw.decisions === null) raw.decisions = [];
  if (!isMapping(raw) || !Array.isArray(raw.decisions))
    throw new PrinciplesError([`${file}: decisions: required list`]);
  const decisions: Decision[] = [];
  const skipped: string[] = [];
  raw.decisions.forEach((e, i) => {
    const at = `${file}: decisions[${i}]`;
    if (!isMapping(e)) {
      skipped.push(`${at}: must be a mapping`);
      return;
    }
    const bad = ["name", "item", "decision"].find((k) => !isNonBlank(e[k]));
    if (bad) {
      skipped.push(`${at}.${bad}: required`);
      return;
    }
    const d: Decision = {
      name: e.name as string,
      item: e.item as string,
      decision: e.decision as string,
    };
    for (const k of ["rationale", "revisit"] as const)
      if (isNonBlank(e[k])) d[k] = e[k];
    const unknown = Object.keys(e).filter((k) => !DECISION_FIELDS.includes(k));
    if (unknown.length)
      skipped.push(`${at}.${unknown[0]}: unknown field (ignored)`);
    decisions.push(d);
  });
  return { decisions, skipped };
}

/**
 * Parse legacy `###` markdown decisions (**Item:** or **Pattern:**,
 * **Decision:**, **Rationale:**, **Revisit:**). A field wraps until a blank
 * line or the next field. Fenced code (the format template) is ignored, and an
 * entry with no Item or Decision is skipped.
 */
export function parseMarkdownDecisions(text: string): Decision[] {
  const out: Decision[] = [];
  const unfenced = text.replace(/^```[\s\S]*?^```/gm, "");
  for (const block of unfenced.split(/^### /m).slice(1)) {
    const [head, ...lines] = block.split("\n");
    const fields: Record<string, string> = {};
    let cur: string | null = null;
    for (const line of lines) {
      const f = line.match(
        /^\*\*(Item|Pattern|Decision|Rationale|Revisit):\*\*\s*(.*)$/,
      );
      if (f) {
        cur = f[1];
        fields[cur] = f[2].trim();
      } else if (cur && line.trim() !== "" && !/^(---|##)/.test(line)) {
        fields[cur] += ` ${line.trim()}`;
      } else cur = null;
    }
    const item = fields.Item ?? fields.Pattern;
    if (!item || !fields.Decision) continue;
    const d: Decision = {
      name: head.replace(/`/g, "").trim(),
      item,
      decision: fields.Decision,
    };
    if (fields.Rationale) d.rationale = fields.Rationale;
    if (fields.Revisit) d.revisit = fields.Revisit;
    out.push(d);
  }
  return out;
}

/** Load the test-readiness decisions registry (new yml, else legacy md, else none). */
export function loadDecisions(
  root: string,
  legacyDir: string = LEGACY_DIR,
): Resolved & { decisions: Decision[]; skipped: string[] } {
  const r = resolveConfig(
    root,
    "test-readiness-decisions",
    undefined,
    legacyDir,
  );
  if (r.source === "none") return { ...r, decisions: [], skipped: [] };
  const text = readFileSync(join(root, r.path as string), "utf8");
  if (r.source === "legacy")
    return { ...r, decisions: parseMarkdownDecisions(text), skipped: [] };
  return { ...r, ...parseYamlDecisions(text, r.path as string) };
}

export const PLUGIN_DEFAULT = resolve(
  import.meta.dir,
  "..",
  "references",
  "principles.yml",
);

/** CLI body; returns the process exit code. */
export function main(
  argv: string[],
  out: (s: string) => void = console.log,
  errOut: (s: string) => void = console.error,
): number {
  const args = [...argv];
  const take = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const decisions = args.includes("--decisions");
  if (decisions) args.splice(args.indexOf("--decisions"), 1);
  const entropy = args.includes("--entropy");
  if (entropy) args.splice(args.indexOf("--entropy"), 1);
  const name = take("--name") ?? "principles";
  const defaultPath = take("--default") ?? PLUGIN_DEFAULT;
  const legacyDir = take("--legacy-dir") ?? LEGACY_DIR;
  const root = args[0] ?? ".";
  try {
    const result = decisions
      ? loadDecisions(root, legacyDir)
      : loadPrinciples(root, { name, defaultPath, legacyDir });
    out(
      JSON.stringify(
        entropy && "principles" in result
          ? {
              ...result,
              ...splitSecurityOwned(
                result.principles,
                readDefaultPrinciples(defaultPath),
              ),
            }
          : result,
      ),
    );
    return 0;
  } catch (e) {
    errOut((e as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
