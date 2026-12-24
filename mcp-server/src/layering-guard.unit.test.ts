/**
 * mcp-server/src/layering-guard.unit.test.ts
 *
 * Guard for the "Layering rule" in docs/architecture.md: MCP tools are thin
 * adapters and "do not filter results after the fact". A tool must not
 * `.filter(...)` fetched rows by comparing a row field to a value, because
 * that value should be sent upstream as a query parameter so `total` and
 * `nextCursor` stay exact. The scanner is structural (the filter callback's
 * parameter compared against another value) and the current tree is held to an
 * explicit, reviewed allowlist of filters the upstream cannot express.
 */

import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POST_FILTER_ALLOWLIST,
  REPEATED_UPSTREAM_ALLOWLIST,
  scanRepeatedUpstreamSource,
  scanToolSource,
  scanToolTree,
  toolSourceFiles,
} from "./layering-guard.ts";

const TOOLS_DIR = join(import.meta.dir, "tools");

describe("scanToolSource fixtures: violations are detected", () => {
  it("flags comparing a row field to an input filter", () => {
    const v = scanToolSource(
      `const rows = asRows(body.tasks).filter((t) => t.status === args.status);\n`,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(1);
  });

  it("flags reversed operands, loose/negated operators and block bodies", () => {
    expect(
      scanToolSource(`rows.filter((r) => args.repo === r.repo);`).length,
    ).toBe(1);
    expect(scanToolSource(`rows.filter((r) => r.repo != repo);`).length).toBe(
      1,
    );
    expect(
      scanToolSource(`rows.filter((r) => {\n  return r.kind === kind;\n});`)
        .length,
    ).toBe(1);
  });

  it("flags set/array membership of a row field and method-chained fields", () => {
    expect(
      scanToolSource(`rows.filter((t) => !DONE.has(String(t.status)));`).length,
    ).toBe(1);
    expect(
      scanToolSource(`rows.filter((t) => ids.includes(t.id));`).length,
    ).toBe(1);
    expect(
      scanToolSource(`rows.filter((a) => a.name.toLowerCase() === lower);`)
        .length,
    ).toBe(1);
  });

  it("handles nested parens and a multi-line call", () => {
    const v = scanToolSource(
      `const x = rows\n  .filter(\n    (p) => (p.state === wanted),\n  )\n  .map(f);\n`,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(2);
  });
});

describe("scanToolSource fixtures: compliant source passes", () => {
  it("allows type guards, truthiness and non-row predicates", () => {
    expect(
      scanToolSource(
        `a.filter(isRow);\na.filter(Boolean);\na.filter((x): x is string => typeof x === "string");\na.filter((f) => f !== null);\na.filter((f) => f !== "id");\nn.filter((n) => !n.startsWith("More rows:"));\n`,
      ),
    ).toEqual([]);
  });

  it("allows typeof shape checks on upstream rows", () => {
    expect(
      scanToolSource(
        `a.filter((a) => typeof a.id === "string" && typeof a.name === "string");`,
      ),
    ).toEqual([]);
  });

  it("allows filtering that never touches a row field comparison", () => {
    expect(
      scanToolSource(`rows.filter((r) => rows.some((o) => o.id));`),
    ).toEqual([]);
  });

  it("ignores filter calls in comments and strings", () => {
    expect(
      scanToolSource(
        `// rows.filter((t) => t.status === s)\nconst s = "rows.filter((t) => t.status === s)";\n`,
      ),
    ).toEqual([]);
  });
});

describe("scanToolSource fixtures: every covered form is flagged", () => {
  it("flags .find, .findLast, .findIndex, .some and .every callbacks", () => {
    for (const m of ["find", "findLast", "findIndex", "some", "every"]) {
      expect(
        scanToolSource(`rows.${m}((r) => r.repo === args.repo);`).length,
      ).toBe(1);
    }
  });

  it("flags .reduce comparing a member of the row (second parameter)", () => {
    const v = scanToolSource(
      `rows.reduce((acc, r) => (r.repo === args.repo ? acc + 1 : acc), 0);`,
    );
    expect(v.length).toBe(1);
  });

  it("flags function-expression callbacks", () => {
    expect(
      scanToolSource(`rows.filter(function (r) { return r.a === b; });`).length,
    ).toBe(1);
  });

  it("flags for...of loops comparing a member of the row, braced or not", () => {
    expect(
      scanToolSource(
        `for (const r of rows) {\n  if (r.repo !== args.repo) continue;\n  out.push(r);\n}\n`,
      ).length,
    ).toBe(1);
    expect(
      scanToolSource(`for (const r of rows) if (r.repo === x) out.push(r);`)
        .length,
    ).toBe(1);
  });

  it("does not flag loops, finds or reduces that never compare a row member", () => {
    expect(
      scanToolSource(
        `for (const r of rows) out.push(r.id);\nrows.reduce((n, r) => n + Number(r.count), 0);\nrows.find(isRow);\nrows.some((r) => r.ok);\n`,
      ),
    ).toEqual([]);
  });
});

describe("MCP tools obey the layering rule (real tree)", () => {
  const files = readdirSync(TOOLS_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  it("finds tool files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  for (const file of files) {
    it(`tools/${file}`, () => {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      const unexpected = scanToolSource(src).filter(
        (v) =>
          !POST_FILTER_ALLOWLIST.some(
            (a) => a.file === file && v.snippet.includes(a.snippet),
          ),
      );
      expect(unexpected).toEqual([]);
    });
  }

  it("every allowlist entry has a reason and still matches a real filter (no stale entries)", () => {
    for (const a of POST_FILTER_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(files).toContain(a.file);
      const src = readFileSync(join(TOOLS_DIR, a.file), "utf8");
      expect(
        scanToolSource(src).some((v) => v.snippet.includes(a.snippet)),
      ).toBe(true);
    }
  });
});

describe("scanRepeatedUpstreamSource fixtures: repeated upstream calls", () => {
  const kinds = (src: string) =>
    scanRepeatedUpstreamSource(src).map((v) => v.kind);

  it("flags a page-follow loop (while with nextCursor)", () => {
    const v = scanRepeatedUpstreamSource(
      `let cursor;\nwhile (true) {\n  const page = await ctx.taskStore.get("/tasks", { cursor });\n  cursor = page.nextCursor;\n  if (!cursor) break;\n}\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["upstream-in-loop", 3]]);
  });

  it("flags do...while and for loops that call upstream", () => {
    expect(
      kinds(
        `do {\n  page = await ctx.taskStore.get("/prs", { cursor });\n} while (page.nextCursor);`,
      ),
    ).toEqual(["upstream-in-loop"]);
    expect(
      kinds(`for (let i = 0; i < n; i++) await ctx.metrics.get("/x");`),
    ).toEqual(["upstream-in-loop"]);
    expect(
      kinds(
        `for (const id of ids) {\n  await ctx.taskStore.get("/tasks/" + id);\n}`,
      ),
    ).toEqual(["upstream-in-loop"]);
  });

  it("flags a per-item lookup in a .map callback (Promise.all fan-out) or forEach", () => {
    expect(
      kinds(
        `await Promise.all(rows.map((r) => ctx.taskStore.get("/prs/" + r.id)));`,
      ),
    ).toEqual(["upstream-in-loop"]);
    expect(
      kinds(
        `rows.forEach(async (r) => { await reader.get("/x", { id: r.id }); });`,
      ),
    ).toEqual(["upstream-in-loop"]);
  });

  it("flags a helper that calls upstream when it is called per item, including a helper of a helper", () => {
    const helper = `async function lookup(ctx, id) {\n  return ctx.taskStore.get("/tasks/" + id);\n}\n`;
    expect(
      kinds(
        `${helper}const out = await Promise.all(ids.map((id) => lookup(ctx, id)));`,
      ),
    ).toEqual(["upstream-helper-in-loop"]);
    expect(
      kinds(`${helper}for (const id of ids) {\n  await lookup(ctx, id);\n}`),
    ).toEqual(["upstream-helper-in-loop"]);
    const outer = `${helper}const wrap = async (ctx, id) => { return lookup(ctx, id); };\n`;
    expect(kinds(`${outer}for (const id of ids) await wrap(ctx, id);`)).toEqual(
      ["upstream-helper-in-loop"],
    );
  });

  it("does not flag a single read, a helper called once, or a loop that never reaches upstream", () => {
    expect(
      kinds(
        `async function lookup(ctx, id) {\n  return ctx.taskStore.get("/tasks");\n}\nconst a = await lookup(ctx, 1);\nconst b = await ctx.metrics.get("/x");\nfor (const r of rows) out.push(r.id);\nrows.map((r) => r.id);\n`,
      ),
    ).toEqual([]);
  });

  it("does not flag one upstream read whose result is mapped afterwards, or prose", () => {
    expect(
      kinds(
        `const body = await ctx.taskStore.get("/tasks");\nconst rows = asRows(body.tasks).map((t) => t.id);\n// while (x) await ctx.taskStore.get("/y");\n`,
      ),
    ).toEqual([]);
  });

  it("does not treat the tail of do...while as a loop around an unrelated read", () => {
    expect(
      kinds(`do {\n  n++;\n} while (n < 3);\nawait ctx.taskStore.get("/x");`),
    ).toEqual([]);
  });
});

/**
 * Each allowlist entry excuses exactly one violation (consumed on match), so a
 * second matching violation in the same file is reported. Unconsumed entries
 * are stale.
 */
function applyRepeatedAllowlist(
  file: string,
  src: string,
  allowlist: readonly { file: string; snippet: string }[],
) {
  const unused = allowlist.filter((a) => a.file === file);
  const unexpected = scanRepeatedUpstreamSource(src).filter((v) => {
    const i = unused.findIndex((a) => v.snippet.includes(a.snippet));
    if (i < 0) return true;
    unused.splice(i, 1);
    return false;
  });
  return { unexpected, stale: unused };
}

describe("repeated-upstream allowlist is consumed per occurrence", () => {
  const read = (n: number) =>
    `for (const s of S${n}) await ctx.taskStore.get("/x", { state: s, limit: 1 });\n`;
  const entry = { file: "a.ts", snippet: "state: s, limit: 1" };

  it("excuses one violation with one entry", () => {
    const r = applyRepeatedAllowlist("a.ts", read(1), [entry]);
    expect(r.unexpected).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  it("reports a second matching violation when only one entry exists", () => {
    const r = applyRepeatedAllowlist("a.ts", read(1) + read(2), [entry]);
    expect(r.unexpected.length).toBe(1);
  });

  it("reports an entry no violation consumed as stale", () => {
    const r = applyRepeatedAllowlist("a.ts", read(1), [entry, entry]);
    expect(r.unexpected).toEqual([]);
    expect(r.stale.length).toBe(1);
  });
});

describe("MCP tools make no repeated upstream calls (real tree)", () => {
  const files = readdirSync(TOOLS_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  for (const file of files) {
    it(`tools/${file}`, () => {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      expect(
        applyRepeatedAllowlist(file, src, REPEATED_UPSTREAM_ALLOWLIST)
          .unexpected,
      ).toEqual([]);
    });
  }

  it("every repeated-upstream allowlist entry has a reason and is consumed by a real violation (no stale entries)", () => {
    for (const a of REPEATED_UPSTREAM_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(files).toContain(a.file);
    }
    for (const file of new Set(
      REPEATED_UPSTREAM_ALLOWLIST.map((a) => a.file),
    )) {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      expect(
        applyRepeatedAllowlist(file, src, REPEATED_UPSTREAM_ALLOWLIST).stale,
      ).toEqual([]);
    }
  });
});

describe("chat tool files are covered by the guard", () => {
  const tmp = () => mkdtempSync(join(tmpdir(), "layering-guard-"));

  it("toolSourceFiles walks subfolders, so chat tool files are scanned", () => {
    const files = toolSourceFiles(TOOLS_DIR);
    expect(files).toContain("chat/chat-registry.ts");
    expect(files).toContain("chat/chat-tool-module.ts");
    expect(files).toContain("registry.ts");
    expect(files.some((f) => f.endsWith(".test.ts"))).toBe(false);
  });

  it("fails on a post-filter added to a chat tool file", () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, "chat"));
      writeFileSync(
        join(dir, "chat", "chat-threads.ts"),
        `export const handler = async (args, ctx) => {\n  const body = await ctx.chat.listThreads(ctx.person, args.agentId);\n  return body.threads.filter((t) => t.state === args.state);\n};\n`,
      );
      writeFileSync(join(dir, "chat", "chat-threads.unit.test.ts"), "x");
      const found = scanToolTree(dir, POST_FILTER_ALLOWLIST);
      expect(found.map((v) => v.file)).toEqual(["chat/chat-threads.ts"]);
      expect(found[0]?.line).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a chat client call repeated per row", () => {
    expect(
      scanRepeatedUpstreamSource(
        `for (const t of ids) await ctx.chat.getThread(ctx.person, a, t);`,
      ).map((v) => v.kind),
    ).toEqual(["upstream-in-loop"]);
  });

  it("the real chat tool files pass both checks", () => {
    for (const file of toolSourceFiles(TOOLS_DIR).filter((f) =>
      f.startsWith("chat/"),
    )) {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      expect(scanToolSource(src)).toEqual([]);
      expect(
        applyRepeatedAllowlist(file, src, REPEATED_UPSTREAM_ALLOWLIST)
          .unexpected,
      ).toEqual([]);
    }
    expect(scanToolTree(TOOLS_DIR, POST_FILTER_ALLOWLIST)).toEqual([]);
  });
});
