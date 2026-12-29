import { describe, expect, it } from "bun:test";
import { sweepNamesModule } from "./security-access-control.ts";

const SWEEP = "test/auth-sweep.test.ts";

describe("sweepNamesModule: module at the repo root", () => {
  it("is not named by an ordinary word, route string or bare specifier", () => {
    const text = [
      "// boots the app and calls each of the users routes on the server",
      "const app = buildApp();",
      'const server = serve("server");',
      'const index = await app.request("/users");',
      'app.request("/app");',
      'import express from "app";',
      'load("app.js");',
    ].join("\n");
    for (const mod of ["app.ts", "server.ts", "users.ts", "index.ts"])
      expect({ mod, named: sweepNamesModule(SWEEP, text, mod) }).toEqual({
        mod,
        named: false,
      });
  });

  it("is named by a relative specifier", () => {
    for (const spec of ["../app", "../app.ts", "../app.js"])
      expect(sweepNamesModule(SWEEP, `import "${spec}";`, "app.ts")).toBe(true);
    expect(sweepNamesModule("sweep.test.ts", "import './app';", "app.ts")).toBe(
      true,
    );
    expect(sweepNamesModule(SWEEP, 'import "../index";', "index.ts")).toBe(
      true,
    );
  });

  it("does not take a bare dot segment as naming the root index", () => {
    for (const text of ['join(here, "..")', 'import ".";'])
      expect(sweepNamesModule("sweep.test.ts", text, "index.ts")).toBe(false);
    expect(sweepNamesModule(SWEEP, 'join(here, "..")', "index.ts")).toBe(false);
  });

  it("is named by its full filename", () => {
    expect(sweepNamesModule(SWEEP, 'load("app.ts");', "app.ts")).toBe(true);
    expect(sweepNamesModule(SWEEP, "// sweeps app.ts.", "app.ts")).toBe(true);
    expect(sweepNamesModule(SWEEP, "// sweeps app.tsx", "app.ts")).toBe(false);
    expect(sweepNamesModule(SWEEP, "// sweeps web/app.ts", "app.ts")).toBe(
      false,
    );
  });
});

describe("sweepNamesModule: module in a directory", () => {
  it("is named by a specifier or an unquoted path", () => {
    const mod = "src/routes/items.ts";
    for (const text of [
      'import "../src/routes/items";',
      'load("src/routes/items");',
      "// sweeps src/routes/items",
    ])
      expect({ text, named: sweepNamesModule(SWEEP, text, mod) }).toEqual({
        text,
        named: true,
      });
  });

  it("takes a dotted path only outside JS/TS", () => {
    const py = "app/handlers/items.py";
    expect(sweepNamesModule(SWEEP, "import app.handlers.items", py)).toBe(true);
    expect(sweepNamesModule(SWEEP, "from app import x", "app.py")).toBe(true);
    expect(
      sweepNamesModule(
        SWEEP,
        "for (const r of app.routes) {}",
        "app/routes.ts",
      ),
    ).toBe(false);
  });

  it("does not let a route string name a top-level folder index", () => {
    const mod = "users/index.ts";
    expect(sweepNamesModule(SWEEP, 'app.request("/users");', mod)).toBe(false);
    expect(sweepNamesModule(SWEEP, 'import "../users";', mod)).toBe(true);
  });

  it("is not named by its basename alone", () => {
    expect(
      sweepNamesModule(SWEEP, "const items = [];", "src/routes/items.ts"),
    ).toBe(false);
  });
});
