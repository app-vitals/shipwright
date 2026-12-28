/**
 * published-surface.ts against real temp-dir repos: which symbols and files a
 * published package exposes, and how dead-code findings are classified.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { filterDeadCode, scanPublishedSurface } from "./published-surface";

const SCRIPT = join(import.meta.dir, "published-surface.ts");
const dirs: string[] = [];
function fixture(files: Record<string, string | object>): string {
  const d = mkdtempSync(join(tmpdir(), "published-surface-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(
      join(d, rel),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `file#symbol` for every surface symbol of one package. */
function surface(root: string, name: string): string[] {
  const pkg = scanPublishedSurface(root).packages.find((p) => p.name === name);
  return (pkg?.symbols ?? []).map((s) => `${s.file}#${s.name}`).sort();
}
function files(root: string, name: string): string[] {
  const pkg = scanPublishedSurface(root).packages.find((p) => p.name === name);
  return pkg?.files ?? [];
}

const dead = (file: string, symbol: string) => ({
  ruleId: "dead_exports",
  file,
  symbol,
});
const orphan = (file: string) => ({
  ruleId: "unreferenced_files",
  file,
  symbol: file.split("/").pop() as string,
});
const keys = (list: { file: string; symbol?: string }[]) =>
  list.map((f) => `${f.file}#${f.symbol}`);

/** Published through publishConfig; entry points at built output. */
const PUBLISH_CONFIG = {
  "packages/pub/package.json": {
    name: "@acme/pub",
    publishConfig: { access: "public" },
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./features/*": "./dist/features/*.js",
      "./package.json": "./package.json",
    },
  },
  "packages/pub/tsconfig.json": `{
    // built with tsc
    "compilerOptions": { "outDir": "dist", "rootDir": "src", },
  }`,
  "packages/pub/src/index.ts": [
    'export * from "./a";',
    'export * as tools from "./tools";',
    'export { b as renamed } from "./b.js";',
    'import c from "./c";',
    "export { c };",
    'export type { Shape } from "./types";',
  ].join("\n"),
  // a <-> cycle re-export each other
  "packages/pub/src/a.ts":
    'export const fromA = 1;\nexport * from "./cycle";\nexport default 1;',
  "packages/pub/src/cycle.ts":
    'export const fromCycle = 1;\nexport * from "./a";',
  "packages/pub/src/tools/index.ts": "export function tool() {}",
  "packages/pub/src/b.ts": "export const b = 1;\nexport const notB = 2;",
  "packages/pub/src/c.ts":
    "export default function c() {}\nexport const extra = 1;",
  "packages/pub/src/types.ts":
    "export interface Shape {}\nexport type Hidden = string;",
  "packages/pub/src/features/one.ts": "export const one = 1;",
  "packages/pub/src/features/deep/two.ts": "export const two = 2;",
  "packages/pub/src/internal.ts": "export const internal = 1;",
};

/** Published through `files` only; hand-written entry, bin map. */
const FILES_ONLY = {
  "packages/files/package.json": {
    name: "@acme/files",
    files: ["lib", "bin"],
    main: "lib/main",
    bin: { acme: "./bin/cli.js" },
  },
  "packages/files/lib/main.js": 'export * from "./util";',
  "packages/files/lib/util.js": "export const util = 1;",
  "packages/files/lib/private.js": "export const hidden = 1;",
  "packages/files/bin/cli.js": "#!/usr/bin/env node\nexport const cli = 1;",
};

const PRIVATE = {
  "packages/priv/package.json": {
    name: "@acme/priv",
    private: true,
    publishConfig: {},
    files: ["src"],
    exports: "./src/index.ts",
  },
  "packages/priv/src/index.ts":
    "export const privUnused = 1;\nexport const privTested = 2;",
  "packages/priv/src/index.unit.test.ts":
    'import { privTested } from "./index";\nprivTested;',
};

const UNPUBLISHED = {
  "services/api/package.json": { name: "api", main: "src/index.ts" },
  "services/api/src/index.ts":
    "export const serviceUnused = 1;\nexport const serviceTested = 2;",
  "services/api/test/api.test.ts":
    'import { serviceTested } from "../src";\nserviceTested;',
};

const ALL = {
  "package.json": { name: "root", private: true },
  ...PUBLISH_CONFIG,
  ...FILES_ONLY,
  ...PRIVATE,
  ...UNPUBLISHED,
};

describe("scanPublishedSurface", () => {
  it("lists only published packages", () => {
    const r = scanPublishedSurface(fixture(ALL));
    expect(r.packages.map((p) => p.name).sort()).toEqual([
      "@acme/files",
      "@acme/pub",
    ]);
    expect(r.warnings).toEqual([]);
  });

  it("follows re-exports from built entry points back to source", () => {
    const root = fixture(PUBLISH_CONFIG);
    const s = "packages/pub/src";
    expect(surface(root, "@acme/pub")).toEqual(
      [
        `${s}/index.ts#Shape`,
        `${s}/index.ts#c`,
        `${s}/index.ts#renamed`,
        `${s}/index.ts#tools`,
        `${s}/a.ts#fromA`,
        `${s}/cycle.ts#fromCycle`,
        `${s}/tools/index.ts#tool`,
        `${s}/b.ts#b`,
        `${s}/c.ts#default`,
        `${s}/types.ts#Shape`,
        `${s}/features/one.ts#one`,
        `${s}/features/deep/two.ts#two`,
      ].sort(),
    );
    expect(files(root, "@acme/pub")).not.toContain(`${s}/internal.ts`);
    expect(files(root, "@acme/pub")).toContain("packages/pub/package.json");
  });

  it("covers a files-only package: main and bin", () => {
    const root = fixture(FILES_ONLY);
    expect(surface(root, "@acme/files")).toEqual([
      "packages/files/bin/cli.js#cli",
      "packages/files/lib/util.js#util",
    ]);
    expect(files(root, "@acme/files")).toEqual([
      "packages/files/bin/cli.js",
      "packages/files/lib/main.js",
      "packages/files/lib/util.js",
    ]);
  });

  it("reads array and nested condition targets, string bin and string exports", () => {
    const root = fixture({
      "package.json": {
        name: "one",
        files: ["src"],
        bin: "src/cli.ts",
        exports: {
          node: { import: ["./src/node.ts"], require: "./src/node.cjs" },
          default: "./src/web.ts",
        },
      },
      "src/cli.ts": "export const cli = 1;",
      "src/node.ts": "export const node = 1;",
      "src/node.cjs": "exports.nodeCjs = 1;",
      "src/web.ts": "export const web = 1;",
    });
    expect(surface(root, "one")).toEqual([
      "src/cli.ts#cli",
      "src/node.cjs#nodeCjs",
      "src/node.ts#node",
      "src/web.ts#web",
    ]);
  });

  it("defaults to index when there is no exports or main", () => {
    const root = fixture({
      "package.json": { name: "idx", files: ["index.ts"] },
      "index.ts": "export const a = 1;",
      "other.ts": "export const b = 1;",
    });
    expect(surface(root, "idx")).toEqual(["index.ts#a"]);
    expect(scanPublishedSurface(root).warnings).toEqual([]);
  });

  it("treats @types-only dependencies and browser module swaps as external", () => {
    const root = fixture({
      "package.json": {
        name: "t",
        files: ["src"],
        main: "src/index.ts",
        browser: { fs: false, path: "path-browserify" },
        devDependencies: { "@types/json-schema": "*" },
      },
      "src/index.ts": 'export type { JSONSchema7 } from "json-schema";',
    });
    expect(scanPublishedSurface(root).warnings).toEqual([]);
  });

  it("maps a wildcard over build output to sources, not the whole package", () => {
    const root = fixture({
      "package.json": {
        name: "w",
        files: ["dist"],
        exports: { "./*": "./dist/*.js" },
      },
      "src/a.ts": "export const a = 1;",
      "scripts/tool.ts": "export const tool = 1;",
    });
    expect(surface(root, "w")).toEqual(["src/a.ts#a"]);
  });

  it("follows re-exports into another workspace package and tsconfig aliases", () => {
    const root = fixture({
      "package.json": { private: true, workspaces: ["packages/*"] },
      "packages/pub/package.json": {
        name: "pub",
        files: ["src"],
        exports: "./src/index.ts",
        dependencies: { "left-pad": "^1.0.0" },
      },
      "packages/pub/tsconfig.json": {
        compilerOptions: { paths: { "@/*": ["./src/*"] } },
      },
      "packages/pub/src/index.ts":
        'export { shared } from "@acme/core/shared";\nexport * from "@/local";\nexport * from "left-pad";',
      "packages/pub/src/local.ts": "export const local = 1;",
      "packages/core/package.json": {
        name: "@acme/core",
        private: true,
        exports: { "./*": "./src/*.ts" },
      },
      "packages/core/src/shared.ts":
        "export const shared = 1;\nexport const other = 1;",
    });
    expect(surface(root, "pub")).toContain(
      "packages/core/src/shared.ts#shared",
    );
    expect(surface(root, "pub")).toContain("packages/pub/src/local.ts#local");
    expect(surface(root, "pub")).not.toContain(
      "packages/core/src/shared.ts#other",
    );
    expect(scanPublishedSurface(root).warnings).toEqual([]);
  });
});

describe("scanPublishedSurface — fails safe", () => {
  const protectsEverything = (files: Record<string, string | object>) => {
    const root = fixture({
      ...files,
      "src/lonely.ts": "export const lonely = 1;",
    });
    const r = scanPublishedSurface(root);
    expect(r.warnings.length).toBeGreaterThan(0);
    const out = filterDeadCode(root, [
      dead("src/lonely.ts", "lonely"),
      orphan("src/lonely.ts"),
    ]);
    expect(out.kept).toEqual([]);
    expect(out.publishedSurface).toHaveLength(2);
  };

  it("when an entry point does not resolve", () => {
    protectsEverything({
      "package.json": { name: "p", files: ["dist"], main: "dist/bundle.js" },
    });
  });

  it("when files ships with no exports, main, bin or index", () => {
    protectsEverything({ "package.json": { name: "p", files: ["src"] } });
  });

  it("when a wildcard export matches nothing", () => {
    protectsEverything({
      "package.json": {
        name: "p",
        files: ["x"],
        exports: { "./*": "./generated/*.js" },
      },
    });
  });

  it("when a re-export cannot be resolved", () => {
    protectsEverything({
      "package.json": { name: "p", files: ["src"], main: "src/index.ts" },
      "src/index.ts": 'export * from "./missing";',
    });
  });

  it("when a re-export is an alias it cannot place", () => {
    protectsEverything({
      "package.json": { name: "p", files: ["src"], main: "src/index.ts" },
      "src/index.ts": 'export * from "~internal/lonely";',
    });
  });

  it("when a reachable module cannot be read", () => {
    protectsEverything({
      "package.json": { name: "p", files: ["src"], main: "src/index.ts" },
      "src/index.ts": "export = factory;",
    });
  });

  it("when package.json is not valid JSON", () => {
    protectsEverything({ "package.json": "{ nope" });
  });
});

describe("filterDeadCode", () => {
  it("sends unused published symbols to published surface, never to fix", () => {
    const root = fixture(ALL);
    const out = filterDeadCode(root, [
      dead("packages/pub/src/b.ts", "b"),
      dead("packages/pub/src/b.ts", "notB"),
      dead("packages/files/lib/util.js", "util"),
      dead("packages/files/lib/private.js", "hidden"),
      dead("packages/priv/src/index.ts", "privUnused"),
      dead("services/api/src/index.ts", "serviceUnused"),
      orphan("packages/pub/src/features/one.ts"),
      orphan("packages/pub/src/internal.ts"),
    ]);
    expect(keys(out.publishedSurface)).toEqual([
      "packages/pub/src/b.ts#b",
      "packages/files/lib/util.js#util",
      "packages/pub/src/features/one.ts#one.ts",
    ]);
    expect(keys(out.kept)).toEqual([
      "packages/pub/src/b.ts#notB",
      "packages/files/lib/private.js#hidden",
      "packages/priv/src/index.ts#privUnused",
      "services/api/src/index.ts#serviceUnused",
      "packages/pub/src/internal.ts#internal.ts",
    ]);
  });

  it("counts an import from a test file as use", () => {
    const root = fixture(ALL);
    const out = filterDeadCode(root, [
      dead("packages/priv/src/index.ts", "privTested"),
      dead("services/api/src/index.ts", "serviceTested"),
      orphan("services/api/src/index.ts"),
    ]);
    expect(out.kept).toEqual([]);
    expect(out.publishedSurface).toEqual([]);
    expect(out.used).toHaveLength(3);
  });

  it("counts use through barrels, aliases, package names and hidden dirs", () => {
    const root = fixture({
      "package.json": {
        name: "app",
        private: true,
        exports: "./src/barrel.ts",
      },
      "tsconfig.json": { compilerOptions: { paths: { "~/*": ["./src/*"] } } },
      "src/barrel.ts":
        'export * from "./impl";\nexport { z as zed } from "./z";',
      "src/impl.ts": "export const viaBarrel = 1;",
      "src/z.ts": "export const z = 1;\nexport const unusedZ = 1;",
      "src/alias.ts": "export const viaAlias = 1;",
      "src/hidden.ts": "export const viaHidden = 1;",
      "src/reexportOnly.ts": "export const lonely = 1;",
      "src/barrel2.ts": 'export { lonely } from "./reexportOnly";',
      "test/a.test.ts":
        'import { viaBarrel, zed } from "app";\nimport { viaAlias } from "~/alias";',
      ".claude/x.test.ts": 'import { viaHidden } from "../src/hidden";',
    });
    const out = filterDeadCode(root, [
      dead("src/impl.ts", "viaBarrel"),
      dead("src/z.ts", "z"),
      dead("src/z.ts", "unusedZ"),
      dead("src/alias.ts", "viaAlias"),
      dead("src/hidden.ts", "viaHidden"),
      dead("src/reexportOnly.ts", "lonely"),
      orphan("src/reexportOnly.ts"),
    ]);
    expect(keys(out.kept)).toEqual([
      "src/z.ts#unusedZ",
      "src/reexportOnly.ts#lonely",
    ]);
    expect(out.used).toHaveLength(5);
  });

  it("passes other rules through and accepts rule_id and line-suffixed paths", () => {
    const root = fixture(ALL);
    const other = { ruleId: "stale_todo", file: "packages/pub/src/b.ts" };
    const out = filterDeadCode(root, [
      other,
      {
        rule_id: "dead_exports",
        file: "./packages/pub/src/b.ts:1",
        symbol: "b",
      },
    ]);
    expect(out.kept).toEqual([other]);
    expect(out.publishedSurface).toHaveLength(1);
  });
});

describe("CLI", () => {
  const run = (...args: string[]) =>
    Bun.spawnSync(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });

  it("scan and filter print JSON", () => {
    const root = fixture(ALL);
    const scan = run("scan", root);
    expect(scan.exitCode).toBe(0);
    expect(JSON.parse(scan.stdout.toString()).packages).toHaveLength(2);

    const candidates = join(root, "candidates.json");
    writeFileSync(
      candidates,
      JSON.stringify([dead("packages/pub/src/b.ts", "b")]),
    );
    const out = run("filter", root, candidates);
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString()).publishedSurface).toHaveLength(1);
  });

  it("exits non-zero with no output when it cannot run", () => {
    const root = fixture(ALL);
    for (const args of [
      ["filter", root, join(root, "none.json")],
      ["scan", join(root, "no-such-dir")],
      ["bogus"],
    ]) {
      const r = run(...args);
      expect(r.exitCode).toBe(2);
      expect(r.stdout.toString()).toBe("");
    }
  });
});
