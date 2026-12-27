import { describe, expect, it } from "bun:test";
import { isPublishedPackage, parseModule } from "./published-surface";

const names = (src: string) => parseModule(src).locals.map((l) => l.name);

describe("isPublishedPackage", () => {
  it("needs a package that is not private and has publishConfig or files", () => {
    expect(isPublishedPackage({ publishConfig: { access: "public" } })).toBe(
      true,
    );
    expect(isPublishedPackage({ files: ["dist"] })).toBe(true);
    expect(isPublishedPackage({ private: true, files: ["dist"] })).toBe(false);
    expect(isPublishedPackage({ private: true, publishConfig: {} })).toBe(
      false,
    );
  });

  it("does not treat 'not private' alone as published", () => {
    expect(isPublishedPackage({ name: "a-service", main: "index.js" })).toBe(
      false,
    );
  });
});

describe("parseModule — declarations", () => {
  it("lists value and type declarations", () => {
    const src = `
      export const a = 1;
      export let b: number, c = 2;
      export function d() { return { export: 1 }; }
      export async function* e() {}
      export class F {}
      export abstract class G {}
      export interface H { x: string }
      export type I = string | number;
      export enum J { A }
      export const enum K { B }
      export declare const l: string;
      export namespace M { export const inner = 1; }
    `;
    expect(names(src)).toEqual("a b c d e F G H I J K l M".split(" "));
    expect(parseModule(src).opaque).toBe(false);
  });

  it("handles several declarators, generics and destructuring", () => {
    const src = `
      export const m: Map<string, number> = new Map<string, number>(), n = [1, 2]
      export const { o, p: q, ...r } = source;
      export const [s, t] = tuple;
    `;
    expect(names(src)).toEqual(["m", "n", "o", "q", "r", "s", "t"]);
  });

  it("does not read generic arguments as declarators", () => {
    const src = `
      export const y: Foo<A, B, C> = make<A, B, C>(), z = 1;
      export const lt = a < b, gt = c > d;
    `;
    expect(names(src)).toEqual(["y", "z", "lt", "gt"]);
  });

  it("records the default export and the local name behind it", () => {
    expect(parseModule("export default function run() {}").locals).toEqual([
      { name: "default", local: "run" },
    ]);
    expect(parseModule("export default class {}").locals).toEqual([
      { name: "default" },
    ]);
    expect(parseModule("export default { a: 1 };").locals).toEqual([
      { name: "default" },
    ]);
    expect(parseModule("const x = 1;\nexport default x;\n").locals).toEqual([
      { name: "default", local: "x" },
    ]);
  });

  it("ignores export text in comments, strings, templates, regexes and JSX", () => {
    const src = [
      "// export const no1 = 1;",
      "/* export const no2 = 1; */",
      'const s = "export const no3 = 1";',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source under test
      "const t = `export const no4 = ${ `nested ${'{'}` } }`;",
      "const r = /['\"`{]/g;",
      "const jsx = <p>Don't stop</p>;",
      "export const yes = a / b / c;",
    ].join("\n");
    expect(names(src)).toEqual(["yes"]);
    expect(parseModule(src).opaque).toBe(false);
  });

  it("ignores exports nested in `declare module` blocks", () => {
    const src = `declare module "x" { export const no: string; }\nexport const yes = 1;`;
    expect(names(src)).toEqual(["yes"]);
  });

  it("marks a module it cannot read as opaque", () => {
    expect(parseModule("export const a = 1;\nfunction f() {").opaque).toBe(
      true,
    );
    expect(parseModule("const a = `never closed").opaque).toBe(true);
    expect(parseModule("export = thing;").opaque).toBe(true);
  });
});

describe("parseModule — re-exports and imports", () => {
  it("lists every re-export form", () => {
    const m = parseModule(`
      export * from "./a";
      export * as ns from "./b";
      export { c, d as e, type f, default as g } from "./c";
      export type { H } from "./d";
      export type * from "./t";
      import x, { y as z } from "./e";
      import * as all from "./f";
      export { x, z, all, local as renamed };
    `);
    expect(m.stars).toEqual(["./a", "./t"]);
    expect(m.named).toEqual([
      { exported: "ns", imported: "*", spec: "./b" },
      { exported: "c", imported: "c", spec: "./c" },
      { exported: "e", imported: "d", spec: "./c" },
      { exported: "f", imported: "f", spec: "./c" },
      { exported: "g", imported: "default", spec: "./c" },
      { exported: "H", imported: "H", spec: "./d" },
      { exported: "x", imported: "default", spec: "./e" },
      { exported: "z", imported: "y", spec: "./e" },
      { exported: "all", imported: "*", spec: "./f" },
    ]);
    expect(m.locals).toEqual([{ name: "renamed", local: "local" }]);
  });

  it("lists what each import form uses", () => {
    const m = parseModule(`
      import a from "./a";
      import { b, c as d, type e } from "./b";
      import type { F } from "./f";
      import * as ns from "./ns";
      import "./side";
      const g = require("./g");
      const h = await import("./h");
      let i: import("./i").Thing;
      import j = require("./j");
    `);
    expect(m.imports).toEqual([
      { spec: "./a", names: ["default"] },
      { spec: "./b", names: ["b", "c", "e"] },
      { spec: "./f", names: ["F"] },
      { spec: "./ns", names: ["*"] },
      { spec: "./side", names: [] },
      { spec: "./g", names: ["*"] },
      { spec: "./h", names: ["*"] },
      { spec: "./i", names: ["*"] },
      { spec: "./j", names: ["*"] },
    ]);
  });

  it("flags CommonJS export assignments", () => {
    expect(parseModule("module.exports = { a };").cjs).toBe(true);
    expect(parseModule("exports.a = 1;").cjs).toBe(true);
    expect(parseModule("export const a = 1;").cjs).toBe(false);
  });
});
