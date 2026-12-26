import { describe, expect, test } from "bun:test";
import {
  detectRequiredParameter,
  detectSingleHome,
  runStructuralDetector,
} from "./pattern-structural-detectors.ts";

const f = (path: string, content: string) => ({ path, content });

describe("single-home", () => {
  const p = {
    id: "one-home",
    paths: ["src/**"],
    canonical_home: "src/claim-ttl.ts",
    detector: { type: "single-home", symbol: "DEFAULT_CLAIM_TTL_MS" },
  };

  test("flags a second definition outside the home", () => {
    const v = detectSingleHome(p, [
      f("src/claim-ttl.ts", "export const DEFAULT_CLAIM_TTL_MS = 1;\n"),
      f("src/other.ts", "\nconst DEFAULT_CLAIM_TTL_MS = 2;\n"),
    ]);
    expect(v).toEqual([
      {
        patternId: "one-home",
        file: "src/other.ts",
        line: 2,
        snippet: "const DEFAULT_CLAIM_TTL_MS = 2;",
      },
    ]);
  });

  test("ignores imports, re-exports, usages, comments and strings", () => {
    const v = detectSingleHome(p, [
      f(
        "src/a.ts",
        [
          'import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl";',
          'export { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl";',
          "export { DEFAULT_CLAIM_TTL_MS };",
          "// const DEFAULT_CLAIM_TTL_MS = 3;",
          'const s = "const DEFAULT_CLAIM_TTL_MS = 3";',
          "const x = DEFAULT_CLAIM_TTL_MS * 2;",
          "const DEFAULT_CLAIM_TTL_MS_OTHER = 1;",
        ].join("\n"),
      ),
    ]);
    expect(v).toEqual([]);
  });

  test("detects function, class, interface, enum and type definitions", () => {
    const q = { ...p, detector: { type: "single-home", symbol: "Thing" } };
    const v = detectSingleHome(q, [
      f(
        "src/a.ts",
        [
          "export function Thing() {}",
          "class Thing {}",
          "interface Thing {}",
          "enum Thing {}",
          "type Thing = string;",
          'import type Thing from "x";',
          "export type { Thing };",
        ].join("\n"),
      ),
    ]);
    expect(v.map((x) => x.line)).toEqual([1, 2, 3, 4, 5]);
  });

  test("shape matches a declaration regex outside the home", () => {
    const q = {
      ...p,
      detector: { type: "single-home", shape: "function\\s+resolve\\w*Scope" },
    };
    const v = detectSingleHome(q, [
      f("src/claim-ttl.ts", "function resolveAccountScope() {}"),
      f(
        "src/b.ts",
        "function resolveAccountScope() {}\nresolveAccountScope();",
      ),
    ]);
    expect(v.map((x) => `${x.file}:${x.line}`)).toEqual(["src/b.ts:1"]);
  });

  test("home option overrides canonical_home and accepts globs", () => {
    const q = {
      ...p,
      detector: { type: "single-home", symbol: "X", home: ["src/core/**"] },
    };
    expect(
      detectSingleHome(q, [
        f("src/core/x.ts", "const X = 1;"),
        f("src/y.ts", "const X = 1;"),
      ]).map((x) => x.file),
    ).toEqual(["src/y.ts"]);
  });

  test("requires exactly one of symbol/shape and a home", () => {
    expect(() =>
      detectSingleHome({ ...p, detector: { type: "single-home" } }, []),
    ).toThrow("symbol or shape");
    expect(() =>
      detectSingleHome(
        {
          ...p,
          canonical_home: undefined,
          detector: { type: "single-home", symbol: "X" },
        },
        [],
      ),
    ).toThrow("detector.home");
  });
});

describe("required-parameter", () => {
  const p = {
    id: "principal-required",
    paths: ["src/**"],
    detector: {
      type: "required-parameter",
      function: "*",
      parameter: "principal",
    },
  };
  const scan = (src: string, over: Record<string, unknown> = {}) =>
    detectRequiredParameter({ ...p, detector: { ...p.detector, ...over } }, [
      f("src/svc.ts", src),
    ]).map((v) => v.line);

  test("flags optional, nullable and defaulted forms", () => {
    const src = [
      "function a(principal?: Principal) {}", // 1
      "function b(principal: Principal | undefined) {}", // 2
      "function c(principal: Principal | null) {}", // 3
      "function d(principal: Principal = SYSTEM) {}", // 4
      "const e = async (principal?: Principal) => {};", // 5
      "class S {",
      "  async list(principal: Principal = x, id: string) {}", // 7
      "}",
    ].join("\n");
    expect(scan(src)).toEqual([1, 2, 3, 4, 5, 7]);
  });

  test("accepts the required form and unrelated parameters", () => {
    const src = [
      "function a(principal: Principal) {}",
      "function b(id?: string, principal: Principal) {}",
      "function c(opts: { principal?: Principal }) {}",
      "function d(cb: (principal?: Principal) => void) {}",
      "const e = async (principal: Principal): Promise<void> => {};",
    ].join("\n");
    expect(scan(src)).toEqual([]);
  });

  test("does not treat calls, control flow, comments or strings as declarations", () => {
    const src = [
      "svc.list(principal ?? undefined);",
      "if (principal?.id) { go(principal); }",
      "// function a(principal?: Principal) {}",
      'const s = "function a(principal?: Principal) {}";',
      "foo(principal = 1);",
    ].join("\n");
    expect(scan(src)).toEqual([]);
  });

  test("filters by function name glob", () => {
    const src =
      "function listTasks(principal?: P) {}\nfunction helper(principal?: P) {}";
    expect(scan(src, { function: "list*" })).toEqual([1]);
    expect(scan(src, { function: ["list*", "help*"] })).toEqual([1, 2]);
  });

  test("names typed arrow consts and function expressions by their binding", () => {
    const src = [
      "const listTasks: Handler<Req> = async (principal?: P) => {};", // 1
      "const listTasks = function (principal?: P) {};", // 2
      "const listAll = async function named(principal?: P) {};", // 3
      "const helper: H = (principal?: P) => {};",
      "const listOk: Handler<Req> = async (principal: P) => {};",
    ].join("\n");
    expect(scan(src, { function: "list*" })).toEqual([1, 2, 3]);
  });

  test("handles multi-line signatures and generics", () => {
    const src = [
      "export async function get<T extends object>(",
      "  id: string,",
      "  principal?: Principal,",
      "): Promise<T> {}",
    ].join("\n");
    expect(scan(src)).toEqual([3]);
  });

  test("require_present also flags functions missing the parameter", () => {
    const src = "function a(id: string) {}\nfunction b(principal: P) {}";
    expect(scan(src)).toEqual([]);
    expect(scan(src, { require_present: true })).toEqual([1]);
  });

  test("ignores function-type annotations", () => {
    const src = [
      "function d(id: string, cb: (principal?: P) => void) {}",
      "type H = (principal?: P) => void;",
      "function ok(principal: P) {}",
      "interface I { cb: (principal?: P) => void; }",
      "type T = { cb: (principal?: P) => void };",
      "let h: (principal?: P) => void;",
      "class C { cb: (principal?: P) => void; }",
    ].join("\n");
    expect(scan(src)).toEqual([]);
  });

  test("still flags object-literal arrow properties and class methods", () => {
    const src = [
      "const o = { foo: (principal?: P) => { return 1; } };", // 1
      "f({ a: { b: (principal?: P) => 1 } });", // 2
      "class C { m(principal?: P) {} }", // 3
    ].join("\n");
    expect(scan(src)).toEqual([1, 2, 3]);
  });

  test("a regex with a lone quote does not blank following code", () => {
    const src = [
      'const re = /["]/g;',
      "function a(principal?: P) {}", // 2
    ].join("\n");
    expect(scan(src)).toEqual([2]);
    expect(scan("const s = 'it\nfunction a(principal?: P) {}")).toEqual([2]);
    expect(scan("const re = /'/; function a(principal?: P) {}")).toEqual([1]);
  });

  test("respects pattern paths", () => {
    expect(
      detectRequiredParameter(p, [
        f("lib/x.ts", "function a(principal?: P) {}"),
      ]),
    ).toEqual([]);
  });

  test("requires function and parameter options", () => {
    expect(() =>
      detectRequiredParameter(
        { ...p, detector: { type: "required-parameter", parameter: "x" } },
        [],
      ),
    ).toThrow("detector.function");
    expect(() =>
      detectRequiredParameter(
        { ...p, detector: { type: "required-parameter", function: "*" } },
        [],
      ),
    ).toThrow("detector.parameter");
  });
});

describe("runStructuralDetector", () => {
  test("dispatches by type and rejects unknown types", () => {
    const p = { id: "x", paths: ["**"], detector: { type: "nope" } };
    expect(() => runStructuralDetector(p, [])).toThrow("unknown detector type");
    expect(
      runStructuralDetector(
        {
          id: "x",
          paths: ["**"],
          detector: {
            type: "required-parameter",
            function: "*",
            parameter: "a",
          },
        },
        [f("a.ts", "function f(a?: string) {}")],
      ),
    ).toHaveLength(1);
  });
});
