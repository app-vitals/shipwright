/**
 * plugins/shipwright/scripts/published-surface.ts
 *
 * Decides, without model judgment, what the entropy patrol may treat as dead
 * code. Removing anything from a published package's surface is a breaking
 * change, so it is never an automatic fix.
 *
 * A package is published when package.json is not private AND has
 * `publishConfig` or `files`. Its surface is every file and symbol reachable
 * from its `exports`, `main` and `bin` entry points (default: index), following
 * re-exports and wildcard subpaths, with built targets mapped back to source.
 * Imports from any file, tests included, count as use.
 *
 * Fails safe: when an entry point or re-export cannot be resolved or read, the
 * whole package is surface and a warning says why.
 *
 * Exports: isPublishedPackage, parseModule, scanPublishedSurface, filterDeadCode
 * CLI:
 *   bun published-surface.ts scan <repoDir>
 *       → {packages: [{name, dir, failSafe, entryPoints, files, symbols}], warnings}
 *   bun published-surface.ts filter <repoDir> <candidates.json>
 *       → {kept, publishedSurface, used, warnings}
 *   Exit 2 with nothing on stdout when it cannot run.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { stripJsonc } from "./entropy-baseline.ts";

// ─── Module parser ────────────────────────────────────────────────────────────

interface Token {
  kind: "id" | "str" | "num" | "punct" | "other";
  value: string;
  /** A line break precedes this token. */
  nl: boolean;
  /** Brace depth the token sits at. */
  depth: number;
}

const ID = /[A-Za-z_$#\u0080-￿][\w$\u0080-￿]*/y;
const NUM = /\d[\w.]*/y;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const BEFORE_REGEX = new Set(
  "return typeof instanceof in of new delete void throw case do else yield await".split(
    " ",
  ),
);

/** Tokens with comments removed. `broken` when the source does not balance. */
function tokenize(src: string): { tokens: Token[]; broken: boolean } {
  const tokens: Token[] = [];
  const open: ("brace" | "template")[] = [];
  let broken = false;
  let nl = false;
  let depth = 0;
  let i = src.startsWith("#!") ? src.indexOf("\n") + 1 || src.length : 0;

  const push = (kind: Token["kind"], value: string) => {
    tokens.push({ kind, value, nl, depth });
    nl = false;
  };
  const sticky = (re: RegExp): string | null => {
    re.lastIndex = i;
    return re.exec(src)?.[0] ?? null;
  };
  /** Consume template text up to the closing backtick or the next `${`. */
  const template = (start: boolean) => {
    const from = i;
    while (i < src.length) {
      if (src[i] === "\\") i += 2;
      else if (src[i] === "`") {
        // Only a template without substitutions has a known value.
        if (start) push("str", src.slice(from, i));
        else push("other", "`");
        i++;
        return;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        i += 2;
        open.push("template");
        push("other", "`");
        return;
      } else i++;
    }
    broken = true;
  };

  while (i < src.length) {
    const c = src[i] as string;
    if (c === "\n") {
      nl = true;
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) broken = true;
      else if (src.slice(i, end).includes("\n")) nl = true;
      i = end === -1 ? src.length : end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n")
        j += src[j] === "\\" ? 2 : 1;
      if (src[j] === c) {
        push("str", src.slice(i + 1, j));
        i = j + 1;
      } else {
        // An apostrophe in JSX text, not a string.
        push("other", c);
        i++;
      }
    } else if (c === "`") {
      i++;
      template(true);
    } else if (c === "/") {
      const prev = tokens.at(-1);
      const allowed =
        !prev ||
        (prev.kind === "punct" && !")]}<".includes(prev.value)) ||
        (prev.kind === "id" && BEFORE_REGEX.has(prev.value));
      const re = allowed ? sticky(REGEX) : null;
      push(re ? "other" : "punct", re ?? c);
      i += re?.length ?? 1;
    } else if (c === "{") {
      push("punct", c);
      open.push("brace");
      depth++;
      i++;
    } else if (c === "}") {
      i++;
      const top = open.pop();
      if (top === "template") template(false);
      else {
        if (!top) broken = true;
        depth--;
        push("punct", c);
      }
    } else if (/\d/.test(c)) {
      const n = sticky(NUM) as string;
      push("num", n);
      i += n.length;
    } else {
      const id = sticky(ID);
      if (id) {
        push("id", id);
        i += id.length;
      } else if (src.startsWith("...", i)) {
        push("punct", "...");
        i += 3;
      } else {
        push("punct", c);
        i++;
      }
    }
  }
  return { tokens, broken: broken || open.length > 0 };
}

export interface ModuleInfo {
  /** Exports declared here. `local` is the binding behind an alias or default. */
  locals: { name: string; local?: string }[];
  /** Re-exports. `imported` is `*` for a whole namespace. */
  named: { exported: string; imported: string; spec: string }[];
  /** `export * from` specifiers. */
  stars: string[];
  /** Imports and requires: what each one uses. */
  imports: { spec: string; names: string[] }[];
  /** Assigns `module.exports` or `exports.x`. */
  cjs: boolean;
  /** Has a construct this parser cannot account for. */
  opaque: boolean;
}

const STATEMENT_START = new Set(
  "export import const let var function class interface type enum declare async".split(
    " ",
  ),
);

export function parseModule(source: string): ModuleInfo {
  const { tokens, broken } = tokenize(source);
  const info: ModuleInfo = {
    locals: [],
    named: [],
    stars: [],
    imports: [],
    cjs: false,
    opaque: broken,
  };
  /** Import bindings, for `import x; export { x }`. */
  const bindings = new Map<string, { imported: string; spec: string }>();
  /** `export { a as b }` and `export default a`, resolved after all imports. */
  const pending: { exported: string; local: string }[] = [];

  const none: Token = { kind: "other", value: "", nl: true, depth: 0 };
  const at = (k: number) => tokens[k] ?? none;
  const is = (k: number, v: string) =>
    at(k).value === v && at(k).kind !== "str";
  const name = (k: number) =>
    at(k).kind === "id" || at(k).kind === "str" ? at(k).value : null;
  const fromSpec = (k: number) =>
    is(k, "from") && at(k + 1).kind === "str" ? at(k + 1).value : null;

  const local = (n: string | null, behind?: string) => {
    if (n === null) info.opaque = true;
    else info.locals.push(behind ? { name: n, local: behind } : { name: n });
  };

  /** `{ a, b as c, type d }` starting at the brace; returns the closing index. */
  const specifiers = (k: number) => {
    const list: { imported: string; exported: string }[] = [];
    let j = k + 1;
    while (j < tokens.length && !is(j, "}")) {
      if (is(j, "type") && name(j + 1) !== null && !is(j + 1, "as")) j++;
      const imported = name(j);
      if (imported === null) {
        j++;
        continue;
      }
      const alias = is(j + 1, "as") ? name(j + 2) : null;
      list.push({ imported, exported: alias ?? imported });
      j += alias === null ? 1 : 3;
    }
    return { list, end: j };
  };

  const parseImport = (i: number) => {
    let j = i + 1;
    if (is(j, "type") && !is(j + 1, "from") && !is(j + 1, ",")) j++;
    if (at(j).kind === "str") {
      info.imports.push({ spec: at(j).value, names: [] });
      return;
    }
    const used: string[] = [];
    const bound: [string, string][] = [];
    if (at(j).kind === "id") {
      // `import x = require("y")`: the require itself is recorded separately.
      if (is(j + 1, "=")) {
        if (is(j + 2, "require") && at(j + 4).kind === "str")
          bindings.set(at(j).value, { imported: "*", spec: at(j + 4).value });
        return;
      }
      used.push("default");
      bound.push([at(j).value, "default"]);
      j += is(j + 1, ",") ? 2 : 1;
    }
    if (is(j, "*") && is(j + 1, "as")) {
      used.push("*");
      bound.push([at(j + 2).value, "*"]);
      j += 3;
    } else if (is(j, "{")) {
      const { list, end } = specifiers(j);
      for (const s of list) {
        used.push(s.imported);
        bound.push([s.exported, s.imported]);
      }
      j = end + 1;
    }
    const spec = fromSpec(j);
    if (spec === null) return;
    info.imports.push({ spec, names: used });
    for (const [binding, imported] of bound)
      bindings.set(binding, { imported, spec });
  };

  /** The `>` closing a `<A, B>` list that starts at `k`, or `k` itself. */
  const genericEnd = (k: number) => {
    let level = 0;
    for (let p = k; p < tokens.length; p++) {
      const t = at(p);
      if (is(p, "<")) level++;
      else if (is(p, ">")) level--;
      else if (is(p, "=") && is(p + 1, ">")) p++;
      else if (t.kind === "punct" && !",.|&[]{}():?".includes(t.value)) break;
      if (level === 0) return p;
    }
    return k;
  };

  /** Binding names of `const a = …, { b } = …`. */
  const declarators = (k: number) => {
    let j = k;
    const patternEnd = (start: number) => {
      let level = 0;
      for (let p = start; p < tokens.length; p++) {
        if (is(p, "{") || is(p, "[")) level++;
        else if (is(p, "}") || is(p, "]")) level--;
        if (level === 0) return p;
      }
      return tokens.length;
    };
    for (;;) {
      if (is(j, "{") || is(j, "[")) {
        const end = patternEnd(j);
        for (let p = j + 1; p < end; p++) {
          if (
            at(p).kind === "id" &&
            ["{", "[", ",", ":", "..."].includes(at(p - 1).value) &&
            [",", "}", "]", "="].includes(at(p + 1).value)
          )
            local(at(p).value);
        }
        j = end + 1;
      } else {
        local(at(j).kind === "id" ? at(j).value : null);
        j++;
      }
      // Skip the type and initializer to the next declarator, if any.
      let level = 0;
      let more = false;
      for (; j < tokens.length && !more; j++) {
        const t = at(j);
        if (t.kind === "punct" && "([{".includes(t.value)) level++;
        else if (t.kind === "punct" && ")]}".includes(t.value)) level--;
        if (level < 0) return;
        if (level > 0) continue;
        if (is(j, ";")) return;
        if (t.nl && t.kind === "id" && STATEMENT_START.has(t.value)) return;
        if (is(j, "<")) j = genericEnd(j);
        if (!is(j, ",")) continue;
        more =
          (at(j + 1).kind === "id" &&
            ([",", ";", "=", ":", "!"].includes(at(j + 2).value) ||
              at(j + 2).nl)) ||
          ((is(j + 1, "{") || is(j + 1, "[")) &&
            is(patternEnd(j + 1) + 1, "="));
      }
      if (!more) return;
    }
  };

  const parseExport = (i: number) => {
    let j = i + 1;
    if (is(j, "default")) {
      j++;
      while (is(j, "async") || is(j, "abstract")) j++;
      if (is(j, "function") || is(j, "class") || is(j, "interface")) {
        j += is(j + 1, "*") ? 2 : 1;
        const n = at(j).kind === "id" ? at(j).value : null;
        local(
          "default",
          n && n !== "extends" && n !== "implements" ? n : undefined,
        );
      } else if (
        at(j).kind === "id" &&
        (is(j + 1, ";") || at(j + 1).nl || j + 1 >= tokens.length)
      ) {
        pending.push({ exported: "default", local: at(j).value });
      } else local("default");
      return;
    }
    if (is(j, "type") && (is(j + 1, "*") || is(j + 1, "{"))) j++;
    if (is(j, "*")) {
      const ns = is(j + 1, "as") ? name(j + 2) : null;
      const spec = fromSpec(ns === null ? j + 1 : j + 3);
      if (spec === null) info.opaque = true;
      else if (ns === null) info.stars.push(spec);
      else info.named.push({ exported: ns, imported: "*", spec });
      return;
    }
    if (is(j, "{")) {
      const { list, end } = specifiers(j);
      const spec = fromSpec(end + 1);
      for (const s of list) {
        if (spec !== null) info.named.push({ ...s, spec });
        else pending.push({ exported: s.exported, local: s.imported });
      }
      return;
    }
    if (is(j, "as") && is(j + 1, "namespace")) return;
    while (is(j, "declare") || is(j, "abstract") || is(j, "async")) j++;
    if (is(j, "import")) {
      if (is(j + 2, "=") && is(j + 3, "require") && at(j + 5).kind === "str")
        info.named.push({
          exported: at(j + 1).value,
          imported: "*",
          spec: at(j + 5).value,
        });
      else local(name(j + 1));
      return;
    }
    if (is(j, "const") && is(j + 1, "enum")) j++;
    if (is(j, "const") || is(j, "let") || is(j, "var")) {
      declarators(j + 1);
      return;
    }
    if (
      ["function", "class", "interface", "type", "enum", "namespace"].includes(
        at(j).value,
      )
    ) {
      j += is(j + 1, "*") ? 2 : 1;
      local(at(j).kind === "id" ? at(j).value : null);
      return;
    }
    // `export = x` and anything unknown.
    info.opaque = true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = at(i);
    if (t.kind !== "id" || is(i - 1, ".")) continue;
    if (t.value === "import") {
      if (is(i + 1, "(")) {
        if (at(i + 2).kind === "str")
          info.imports.push({ spec: at(i + 2).value, names: ["*"] });
      } else if (!is(i + 1, ".") && !is(i + 1, ":")) parseImport(i);
    } else if (t.value === "require") {
      const k = is(i + 1, ".") && is(i + 2, "resolve") ? i + 3 : i + 1;
      if (is(k, "(") && at(k + 1).kind === "str")
        info.imports.push({ spec: at(k + 1).value, names: ["*"] });
    } else if (t.value === "module" && is(i + 1, ".") && is(i + 2, "exports")) {
      info.cjs = true;
      if (is(i + 3, ".") && is(i + 5, "=")) local(name(i + 4));
    } else if (t.value === "exports" && is(i + 1, ".") && is(i + 3, "=")) {
      info.cjs = true;
      local(name(i + 2));
    } else if (t.value === "export" && t.depth === 0 && !is(i + 1, ":")) {
      parseExport(i);
    }
  }

  for (const p of pending) {
    const bound = bindings.get(p.local);
    if (bound) info.named.push({ exported: p.exported, ...bound });
    else local(p.exported, p.local === p.exported ? undefined : p.local);
  }
  return info;
}

// ─── Repo model ───────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

interface Package {
  /** Repo-relative, `""` for the root. */
  dir: string;
  name: string;
  /** null when package.json cannot be parsed. */
  json: Json | null;
}

export function isPublishedPackage(pkg: Json): boolean {
  return (
    !pkg.private && (pkg.publishConfig !== undefined || pkg.files !== undefined)
  );
}

interface TsConfig {
  outDirs: string[];
  rootDir?: string;
  baseUrl?: string;
  paths?: { base: string; map: Record<string, string[]> };
}

const CODE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const BUILT_EXT = /(\.d)?\.[cm]?[jt]sx?$/;
const ASSET_FILE =
  /\.(json|css|scss|less|wasm|node|md|txt|ya?ml|html|svg|png|jpe?g|sh)$/i;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)__tests__\//;
const FIXTURE_DIR = /(^|\/)(__fixtures__|__mocks__|fixtures|testdata)(\/|$)/;
/** Skipped only beside a package.json, where they are build output. */
const OUTPUT_DIRS = new Set(["dist", "build", "out", ".output", "coverage"]);
const BUILD_PREFIX = new Set(["dist", "build", "lib", "out", "esm", "cjs"]);
const FORMAT_DIRS = new Set(["esm", "cjs", "es", "mjs", "types"]);
const BUILTINS = new Set(builtinModules);

const clean = (p: string) => {
  const n = posix.normalize(p);
  return n === "." ? "" : n.replace(/^\.\//, "").replace(/\/$/, "");
};
const inDir = (file: string, dir: string) =>
  dir === "" || file.startsWith(`${dir}/`);

/** Every string target of an `exports`-style value, whatever the condition. */
function targets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.values(value).flatMap(targets);
  return [];
}

/** `exports` as `[subpath, targets]` pairs. */
function subpaths(exp: unknown): [string, string[]][] {
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const entries = Object.entries(exp);
    if (entries.some(([k]) => k.startsWith(".")))
      return entries.map(([k, v]) => [k, targets(v)]);
  }
  return [[".", targets(exp)]];
}

/** Match `request` against subpath-pattern keys; returns the filled targets. */
function matchPattern(
  entries: [string, string[]][],
  request: string,
): string[] | null {
  const exact = entries.find(([k]) => k === request);
  if (exact) return exact[1];
  let best: { length: number; targets: string[] } | null = null;
  for (const [key, list] of entries) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const head = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (
      request.length >= head.length + tail.length &&
      request.startsWith(head) &&
      request.endsWith(tail) &&
      head.length >= (best?.length ?? 0)
    ) {
      const fill = request.slice(head.length, request.length - tail.length);
      best = {
        length: head.length,
        targets: list.map((t) => t.replaceAll("*", fill)),
      };
    }
  }
  return best?.targets ?? null;
}

type Resolution = { files: string[] } | "external" | "unresolved";

class Repo {
  readonly files = new Set<string>();
  readonly packages: Package[] = [];
  private modules = new Map<string, ModuleInfo>();
  private tsconfigs = new Map<string, TsConfig>();
  private configs = new Map<Package, TsConfig[]>();
  private byName = new Map<string, Package>();
  private dependencies = new Set<string>();

  constructor(readonly root: string) {
    if (!statSync(root).isDirectory())
      throw new Error(`not a directory: ${root}`);
    this.walk("");
    this.packages.sort((a, b) => a.dir.localeCompare(b.dir));
    for (const p of this.packages) {
      if (p.name && !this.byName.has(p.name)) this.byName.set(p.name, p);
      for (const [field, deps] of Object.entries(p.json ?? {}))
        if (/dependencies$/i.test(field))
          for (const d of Object.keys(deps as Json)) this.dependencies.add(d);
    }
  }

  private walk(dir: string) {
    const entries = readdirSync(join(this.root, dir), { withFileTypes: true });
    const isPackage = entries.some((e) => e.name === "package.json");
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        if (isPackage && OUTPUT_DIRS.has(e.name)) continue;
        this.walk(rel);
      } else if (e.isFile()) {
        this.files.add(rel);
        if (e.name === "package.json" && !FIXTURE_DIR.test(dir))
          this.addPackage(dir);
      }
    }
  }

  private addPackage(dir: string) {
    let json: Json | null = null;
    try {
      const parsed = JSON.parse(this.read(join(dir, "package.json")));
      if (parsed && typeof parsed === "object") json = parsed;
    } catch {
      // Unknown publish status: handled as published (fail safe).
    }
    // A nameless `{"type": "module"}` marker does not start a new package.
    if (
      json &&
      dir &&
      !json.name &&
      json.files === undefined &&
      json.publishConfig === undefined
    )
      return;
    const n = typeof json?.name === "string" ? json.name : "";
    this.packages.push({ dir, name: n, json });
  }

  private read(rel: string): string {
    return readFileSync(join(this.root, rel), "utf-8");
  }

  module(file: string): ModuleInfo {
    let m = this.modules.get(file);
    if (!m) {
      m = parseModule(this.read(file));
      this.modules.set(file, m);
    }
    return m;
  }

  /**
   * A script file this parser reads: a code extension, or an extensionless file
   * unless its shebang names another interpreter.
   */
  isCode(file: string): boolean {
    if (CODE_FILE.test(file)) return true;
    if (posix.basename(file).includes(".")) return false;
    const first = this.read(file).split("\n", 1)[0] as string;
    return !first.startsWith("#!") || /\b(node|bun|deno)\b/.test(first);
  }

  /** The innermost package holding `file` (packages are sorted by dir). */
  packageOf(file: string): Package | undefined {
    let found: Package | undefined;
    for (const p of this.packages) if (inDir(file, p.dir)) found = p;
    return found;
  }

  private tsconfig(path: string, seen = new Set<string>()): TsConfig {
    const cached = this.tsconfigs.get(path);
    if (cached) return cached;
    const out: TsConfig = { outDirs: [] };
    if (seen.has(path) || !this.files.has(path)) return out;
    seen.add(path);
    let json: Json;
    try {
      json = JSON.parse(stripJsonc(this.read(path)));
    } catch {
      return out;
    }
    const dir = posix.dirname(path);
    const at = (p: string) => clean(posix.join(dir, p));
    for (const ext of targets(json.extends)) {
      if (!ext.startsWith(".")) continue;
      const base = at(ext.endsWith(".json") ? ext : `${ext}.json`);
      const parent = this.tsconfig(base, seen);
      out.outDirs = parent.outDirs;
      out.rootDir = parent.rootDir ?? out.rootDir;
      out.baseUrl = parent.baseUrl ?? out.baseUrl;
      out.paths = parent.paths ?? out.paths;
    }
    const co = (json.compilerOptions ?? {}) as Json;
    const dirs = [co.outDir, co.declarationDir].filter(
      (d) => typeof d === "string",
    ) as string[];
    if (dirs.length) out.outDirs = dirs.map(at);
    if (typeof co.rootDir === "string") out.rootDir = at(co.rootDir);
    if (typeof co.baseUrl === "string") out.baseUrl = at(co.baseUrl);
    if (co.paths && typeof co.paths === "object")
      out.paths = {
        base: out.baseUrl ?? clean(dir),
        map: co.paths as Record<string, string[]>,
      };
    this.tsconfigs.set(path, out);
    return out;
  }

  private nearestTsconfig(file: string): TsConfig | null {
    let dir = posix.dirname(file);
    for (;;) {
      const path = clean(posix.join(dir, "tsconfig.json"));
      if (this.files.has(path)) return this.tsconfig(path);
      if (dir === ".") return null;
      dir = posix.dirname(dir);
    }
  }

  private packageConfigs(pkg: Package): TsConfig[] {
    let found = this.configs.get(pkg);
    if (!found) {
      found = [...this.files]
        .filter(
          (f) =>
            clean(posix.dirname(f)) === pkg.dir &&
            /^tsconfig(\..+)?\.json$/.test(posix.basename(f)),
        )
        .map((f) => this.tsconfig(f));
      this.configs.set(pkg, found);
    }
    return found;
  }

  /** An exact file, or one found by adding or swapping extensions. */
  private file(base: string): string | null {
    if (this.files.has(base)) return base;
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    const candidates = [
      ...CODE_EXT.map((e) => base + e),
      `${base}.d.ts`,
      ...(stem !== base ? CODE_EXT.map((e) => stem + e) : []),
      ...CODE_EXT.map((e) => clean(posix.join(base, `index${e}`))),
    ];
    return candidates.find((c) => this.files.has(c)) ?? null;
  }

  /**
   * Possible sources (repo-relative) of a path that may point at build output.
   * `fallback` holds the looser guesses that drop the build directory.
   */
  private sources(pkg: Package, rel: string) {
    const out = new Set<string>();
    const fallback = new Set<string>();
    const add = (p: string) => out.add(clean(posix.join(pkg.dir, p)));
    const full = clean(posix.join(pkg.dir, rel));
    for (const cfg of this.packageConfigs(pkg)) {
      for (const outDir of cfg.outDirs) {
        if (!outDir || !full.startsWith(`${outDir}/`)) continue;
        const rest = full.slice(outDir.length + 1);
        if (cfg.rootDir !== undefined)
          out.add(clean(posix.join(cfg.rootDir, rest)));
        else {
          add(`src/${rest}`);
          add(rest);
        }
      }
    }
    const parts = clean(rel).split("/");
    if (parts.length > 1 && BUILD_PREFIX.has(parts[0] as string)) {
      let rest = parts.slice(1);
      for (;;) {
        add(`src/${rest.join("/")}`);
        fallback.add(clean(posix.join(pkg.dir, rest.join("/"))));
        if (rest.length < 2 || !FORMAT_DIRS.has(rest[0] as string)) break;
        rest = rest.slice(1);
      }
    }
    return { likely: [...out], fallback: [...fallback] };
  }

  /** Files behind a package-relative entry target. Empty when unresolved. */
  target(pkg: Package, rel: string): string[] {
    const found = new Set<string>();
    const direct = this.file(clean(posix.join(pkg.dir, rel)));
    if (direct) found.add(direct);
    const { likely, fallback } = this.sources(pkg, rel);
    for (const source of [...likely, ...fallback]) {
      const hit = this.file(source.replace(BUILT_EXT, ""));
      if (hit) found.add(hit);
    }
    return [...found];
  }

  /** Files matched by a wildcard target such as `./dist/*.js`. */
  wildcard(pkg: Package, rel: string): string[] {
    const pattern = rel.endsWith("/") ? `${rel}*` : rel;
    const asset = ASSET_FILE.test(pattern);
    const match = (stems: string[]) => {
      const regexes = stems.map((s) => {
        const stem = asset ? s : s.replace(BUILT_EXT, "");
        const escaped = stem.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- stems come from the scanned repo's package manifest; metacharacters are escaped and only the star becomes a wildcard
        return new RegExp(`^${escaped.replaceAll("*", ".*")}$`);
      });
      return [...this.files].filter(
        (f) =>
          !TEST_FILE.test(f) &&
          regexes.some(
            (re) => re.test(f) || (!asset && re.test(f.replace(BUILT_EXT, ""))),
          ),
      );
    };
    const { likely, fallback } = this.sources(pkg, pattern);
    // `dist/*` must not widen to every file when `src/*` already explains it.
    const found = match([clean(posix.join(pkg.dir, pattern)), ...likely]);
    return found.length ? found : match(fallback);
  }

  /** The files behind the targets an `exports` or `imports` entry names. */
  private resolveTargets(pkg: Package, wanted: string[]): Resolution {
    const files = wanted.flatMap((t) => this.target(pkg, t));
    return files.length ? { files } : "unresolved";
  }

  /** A `pkg/subpath` import of a package in this repo. */
  private packageImport(pkg: Package, request: string): Resolution {
    const json = pkg.json ?? {};
    let wanted: string[] | null;
    if (json.exports !== undefined)
      wanted = matchPattern(subpaths(json.exports), request);
    else if (request === ".")
      wanted = [(json.main as string | undefined) ?? "index"];
    else wanted = [request];
    return this.resolveTargets(pkg, wanted ?? []);
  }

  resolve(from: string, raw: string): Resolution {
    const spec = raw.replace(/\?.*$/, "");
    const pkg = this.packageOf(from);
    if (/^\.\.?(\/|$)/.test(spec)) {
      const path = clean(posix.join(posix.dirname(from), spec));
      const direct = this.file(path);
      if (direct) return { files: [direct] };
      // e.g. a bin script requiring ../dist/cli.js
      const owner = this.packageOf(path);
      const built = owner
        ? this.target(owner, path.slice(owner.dir ? owner.dir.length + 1 : 0))
        : [];
      return built.length ? { files: built } : "unresolved";
    }
    // `node:fs`, `bun:test`, `virtual:x`: never a file in this repo.
    if (/^[a-z]+:/i.test(spec) || spec === "bun" || BUILTINS.has(spec))
      return "external";

    const cfg = this.nearestTsconfig(from);
    if (cfg?.paths) {
      const entries = Object.entries(cfg.paths.map);
      const mapped = matchPattern(entries, spec);
      if (mapped) {
        const base = cfg.paths.base;
        const files = mapped.flatMap((t) => {
          const hit = this.file(clean(posix.join(base, t)));
          return hit ? [hit] : [];
        });
        if (files.length) return { files };
        // A catch-all pattern also matches real dependencies.
        if (mapped.length && !("*" in cfg.paths.map)) return "unresolved";
      }
    }
    if (spec.startsWith("#")) {
      const imports = pkg?.json?.imports;
      const wanted = imports
        ? matchPattern(
            Object.entries(imports as Json).map(([k, v]) => [k, targets(v)]),
            spec,
          )
        : null;
      return pkg ? this.resolveTargets(pkg, wanted ?? []) : "unresolved";
    }
    const parts = spec.split("/");
    const n = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    const local = this.byName.get(n as string);
    if (local) {
      const rest = spec.slice((n as string).length + 1);
      return this.packageImport(local, rest ? `./${rest}` : ".");
    }
    if (cfg?.baseUrl !== undefined) {
      const hit = this.file(clean(posix.join(cfg.baseUrl, spec)));
      if (hit) return { files: [hit] };
    }
    // Anything else undeclared may be an alias to a file here.
    const types = `@types/${(n as string).replace(/^@/, "").replace("/", "__")}`;
    return this.dependencies.has(n as string) || this.dependencies.has(types)
      ? "external"
      : "unresolved";
  }

  /** Whether `file` exports `name`, directly or through `export *`. */
  provides(file: string, name: string, seen = new Set<string>()): boolean {
    if (seen.has(file) || !this.isCode(file)) return false;
    seen.add(file);
    const m = this.module(file);
    if (m.cjs || m.opaque) return true;
    if (m.locals.some((l) => l.name === name)) return true;
    if (m.named.some((r) => r.exported === name)) return true;
    return m.stars.some((spec) => {
      const r = this.resolve(file, spec);
      return (
        typeof r === "object" &&
        r.files.some((f) => this.provides(f, name, seen))
      );
    });
  }
}

// ─── Surface ──────────────────────────────────────────────────────────────────

/** `all`: every export; `star`: all but default; anything else: one export. */
type Mode = "all" | "star" | { name: string };

interface Exposed {
  all: boolean;
  star: boolean;
  /** Export names and the local bindings behind them. */
  names: Set<string>;
  /** Export names to list. */
  symbols: Set<string>;
}

class Surface {
  readonly exposed = new Map<string, Exposed>();
  readonly warnings: string[] = [];
  private seen = new Set<string>();
  private failed = new Set<Package>();

  constructor(
    private repo: Repo,
    readonly pkg: Package,
  ) {}

  get failSafe() {
    return this.failed.has(this.pkg);
  }

  private entry(file: string): Exposed {
    let e = this.exposed.get(file);
    if (!e) {
      e = { all: false, star: false, names: new Set(), symbols: new Set() };
      this.exposed.set(file, e);
    }
    return e;
  }

  /** Give up on reachability: everything in the package is surface. */
  fail(pkg: Package, reason: string) {
    if (this.failed.has(pkg)) return;
    this.failed.add(pkg);
    this.warnings.push(
      `${pkg.dir || "."}: ${reason}; treating every file in the package as published surface`,
    );
    for (const file of this.repo.files) {
      const owner = this.repo.packageOf(file);
      if (owner === pkg || (inDir(file, pkg.dir) && !owner?.name))
        this.walk(file, "all");
    }
  }

  /** Give up on both the package holding `file` and the one being walked. */
  private failAt(file: string, reason: string) {
    this.fail(this.repo.packageOf(file) ?? this.pkg, reason);
    this.fail(this.pkg, reason);
  }

  private follow(from: string, spec: string, mode: Mode) {
    const r = this.repo.resolve(from, spec);
    if (r === "external") return;
    if (r === "unresolved") {
      this.failAt(from, `cannot resolve "${spec}" from ${from}`);
      return;
    }
    for (const file of r.files) this.walk(file, mode);
  }

  walk(file: string, mode: Mode) {
    const key = `${file}\0${typeof mode === "string" ? mode : `=${mode.name}`}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const e = this.entry(file);
    if (mode === "all") e.all = true;
    if (mode === "star") e.star = true;
    if (!this.repo.isCode(file)) return;

    const m = this.repo.module(file);
    if (m.opaque) this.failAt(file, `cannot read every export of ${file}`);
    const one = typeof mode === "string" ? null : mode.name;
    const wanted = (n: string) =>
      one === null ? mode === "all" || n !== "default" : n === one;

    let found = false;
    for (const l of m.locals) {
      if (!wanted(l.name)) continue;
      found = true;
      e.names.add(l.name);
      e.symbols.add(l.name);
      if (l.local) e.names.add(l.local);
    }
    for (const r of m.named) {
      if (!wanted(r.exported)) continue;
      found = true;
      e.names.add(r.exported);
      e.symbols.add(r.exported);
      this.follow(
        file,
        r.spec,
        r.imported === "*" ? "all" : { name: r.imported },
      );
    }
    // CommonJS: whatever it requires may be what it exports.
    if (m.cjs) for (const imp of m.imports) this.follow(file, imp.spec, "all");

    if (one === null) {
      for (const spec of m.stars) this.follow(file, spec, "star");
      return;
    }
    e.names.add(one);
    if (found || m.cjs) return;
    let external = false;
    for (const spec of m.stars) {
      const r = this.repo.resolve(file, spec);
      if (r === "external") external = true;
      else if (r === "unresolved") this.follow(file, spec, mode);
      else
        for (const f of r.files)
          if (this.repo.provides(f, one)) {
            found = true;
            this.walk(f, mode);
          }
    }
    if (!found && !external)
      this.fail(this.pkg, `cannot find export "${one}" in ${file}`);
  }
}

interface EntryPoint {
  entry: string;
  target: string;
  files: string[];
}

function entryPoints(repo: Repo, surface: Surface): EntryPoint[] {
  const pkg = surface.pkg;
  const json = pkg.json as Json;
  const declared: [string, string][] = [];
  // publishConfig can override entry fields at publish time.
  const manifests = [json, (json.publishConfig ?? {}) as Json];
  let hasMain = false;
  for (const m of manifests) {
    if (m.exports !== undefined) {
      hasMain = true;
      for (const [key, list] of subpaths(m.exports))
        for (const t of list) declared.push([`exports ${key}`, t]);
    }
    if (m.main !== undefined) hasMain = true;
    for (const field of ["main", "module", "types", "typings"])
      for (const t of targets(m[field])) declared.push([field, t]);
    // A `browser` map may also swap in other modules, which are not ours.
    for (const t of targets(m.browser))
      if (typeof m.browser === "string" || t.startsWith("."))
        declared.push(["browser", t]);
    for (const t of targets(m.bin)) declared.push(["bin", t]);
  }

  const out: EntryPoint[] = [];
  for (const [entry, target] of declared) {
    const asset = ASSET_FILE.test(target);
    const files = /\*|\/$/.test(target)
      ? repo.wildcard(pkg, target)
      : repo.target(pkg, target);
    out.push({ entry, target, files });
    if (!files.length && !asset)
      surface.fail(pkg, `entry point "${target}" does not resolve`);
  }
  if (!hasMain) {
    const files = repo.target(pkg, "index");
    if (files.length) out.push({ entry: "default", target: "index", files });
  }
  if (!out.some((e) => e.files.some((f) => repo.isCode(f))))
    surface.fail(pkg, "no resolvable exports, main, bin or index");
  return out;
}

function surfaces(repo: Repo) {
  const out: { surface: Surface; entries: EntryPoint[] }[] = [];
  for (const pkg of repo.packages) {
    if (pkg.json && !isPublishedPackage(pkg.json)) continue;
    const surface = new Surface(repo, pkg);
    let entries: EntryPoint[] = [];
    if (!pkg.json) surface.fail(pkg, "package.json is not valid JSON");
    else entries = entryPoints(repo, surface);
    for (const e of entries)
      for (const file of e.files) surface.walk(file, "all");
    out.push({ surface, entries });
  }
  return out;
}

export function scanPublishedSurface(root: string) {
  const all = surfaces(new Repo(root));
  return {
    packages: all.map(({ surface, entries }) => ({
      name: surface.pkg.name,
      dir: surface.pkg.dir || ".",
      failSafe: surface.failSafe,
      entryPoints: entries,
      files: [...surface.exposed.keys()].sort(),
      symbols: [...surface.exposed]
        .flatMap(([file, e]) => [...e.symbols].map((name) => ({ file, name })))
        .sort(
          (a, b) =>
            a.file.localeCompare(b.file) || a.name.localeCompare(b.name),
        ),
    })),
    warnings: [...new Set(all.flatMap((s) => s.surface.warnings))],
  };
}

// ─── Use ──────────────────────────────────────────────────────────────────────

/** Who imports what, across every source file (tests included). */
function usage(repo: Repo) {
  const referenced = new Set<string>();
  const names = new Map<string, Set<string>>();
  const use = (file: string, name: string) => {
    let used = names.get(file);
    if (!used) {
      used = new Set();
      names.set(file, used);
    }
    if (used.has(name)) return;
    used.add(name);
    if (!repo.isCode(file)) return;
    // Follow the name through re-exports to where it is declared.
    const m = repo.module(file);
    const through = (spec: string, n: string) => {
      const r = repo.resolve(file, spec);
      if (typeof r === "object") for (const f of r.files) use(f, n);
    };
    let found = false;
    for (const l of m.locals) {
      if (name !== "*" && l.name !== name) continue;
      found = true;
      if (l.local) used.add(l.local);
    }
    for (const r of m.named) {
      if (name !== "*" && r.exported !== name) continue;
      found = true;
      through(r.spec, r.imported);
    }
    if (name === "*" || !found) for (const spec of m.stars) through(spec, name);
  };

  for (const file of repo.files) {
    if (!CODE_FILE.test(file)) continue;
    const m = repo.module(file);
    const refer = (spec: string): string[] => {
      const r = repo.resolve(file, spec);
      if (typeof r !== "object") return [];
      const others = r.files.filter((f) => f !== file);
      for (const f of others) referenced.add(f);
      return others;
    };
    for (const imp of m.imports)
      for (const target of refer(imp.spec))
        for (const n of imp.names) use(target, n);
    // A re-export references the file but is not itself a use of its symbols.
    for (const spec of [...m.stars, ...m.named.map((r) => r.spec)]) refer(spec);
  }

  return {
    file: (f: string) => referenced.has(f),
    symbol: (f: string, symbol: string) => {
      const used = names.get(f);
      return !!used && (used.has("*") || used.has(symbol));
    },
  };
}

// ─── Filter ───────────────────────────────────────────────────────────────────

export interface Candidate {
  ruleId?: string;
  rule_id?: string;
  file: string;
  symbol?: string | null;
}

/**
 * Split findings: `used` are false positives to drop, `publishedSurface` are
 * reported but never queued, `kept` carry on as findings. Rules other than
 * dead_exports and unreferenced_files pass through.
 */
export function filterDeadCode<T extends Candidate>(
  root: string,
  candidates: T[],
) {
  const repo = new Repo(root);
  const all = surfaces(repo).map((s) => s.surface);
  const uses = usage(repo);
  const kept: T[] = [];
  const publishedSurface: T[] = [];
  const used: T[] = [];

  for (const c of candidates) {
    const rule = c.ruleId ?? c.rule_id;
    if (rule !== "dead_exports" && rule !== "unreferenced_files") {
      kept.push(c);
      continue;
    }
    const path = c.file.replace(/(:\d+)+$/, "");
    const file = clean(isAbsolute(path) ? relative(resolve(root), path) : path);
    const symbol = rule === "dead_exports" ? c.symbol : null;
    const isUsed =
      rule === "unreferenced_files"
        ? uses.file(file)
        : !!symbol && uses.symbol(file, symbol);
    const isPublished = all.some((s) => {
      const e = s.exposed.get(file);
      if (!e) return false;
      if (!symbol || e.all || e.names.has(symbol)) return true;
      return e.star && symbol !== "default";
    });
    (isUsed ? used : isPublished ? publishedSurface : kept).push(c);
  }

  return {
    kept,
    publishedSurface,
    used,
    warnings: [...new Set(all.flatMap((s) => s.warnings))],
  };
}

if (import.meta.main) {
  const [cmd, dir, candidates] = process.argv.slice(2);
  try {
    if (cmd === "scan" && dir) {
      console.log(JSON.stringify(scanPublishedSurface(dir), null, 2));
    } else if (cmd === "filter" && dir && candidates) {
      const list = JSON.parse(readFileSync(candidates, "utf-8"));
      if (!Array.isArray(list))
        throw new Error("candidates must be a JSON array");
      console.log(JSON.stringify(filterDeadCode(dir, list), null, 2));
    } else {
      throw new Error(
        "Usage: bun published-surface.ts scan <repoDir> | filter <repoDir> <candidates.json>",
      );
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
