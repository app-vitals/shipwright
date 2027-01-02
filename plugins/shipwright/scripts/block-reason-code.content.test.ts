/**
 * Every block write in plugins/shipwright/scripts/ sends a `reasonCode`.
 *
 * A block write is an object literal that has a `blockedReason` key,
 * `status: "blocked"` or `blocked: true`. It must have a `reasonCode` key of its
 * own. A literal whose `status` is only sometimes "blocked" may instead spread
 * one that carries the code.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const transpiler = new Bun.Transpiler({ loader: "ts" });

interface Literal {
  /** The text between the braces, nested braces emptied. */
  own: string;
  /** The text between the braces, nested braces included. */
  full: string;
}

/** Every `{…}` in the source, with comments, types and other strings removed. */
function braces(source: string): Literal[] {
  const js = transpiler.transformSync(source);
  const out: Literal[] = [];
  let i = 0;

  const quoted = (quote: string): string => {
    const start = i++;
    while (i < js.length && js[i] !== quote) i += js[i] === "\\" ? 2 : 1;
    i++;
    const text = js.slice(start, i);
    return text === '"blocked"' ? text : '""';
  };

  const template = (): string => {
    let inner = "";
    i++;
    while (i < js.length && js[i] !== "`") {
      if (js[i] === "\\") i += 2;
      else if (js.startsWith("${", i)) {
        i += 2;
        inner += code().full;
      } else i++;
    }
    i++;
    return `""${inner}`;
  };

  const regex = (): string => {
    let inClass = false;
    i++;
    while (i < js.length && (inClass || js[i] !== "/")) {
      if (js[i] === "\\") i++;
      else if (js[i] === "[") inClass = true;
      else if (js[i] === "]") inClass = false;
      i++;
    }
    i++;
    return '""';
  };

  /** Reads up to the closing brace of the current level. */
  function code(): Literal {
    let own = "";
    let full = "";
    const add = (text: string) => {
      own += text;
      full += text;
    };
    while (i < js.length) {
      const c = js[i] as string;
      if (c === "}") {
        i++;
        break;
      }
      if (c === "{") {
        i++;
        const child = code();
        out.push(child);
        own += "{}";
        full += `{${child.full}}`;
      } else if (c === '"' || c === "'") add(quoted(c));
      else if (c === "`") add(template());
      else if (
        c === "/" &&
        /(^|[(,=:[!&|?;+\-*%<>~^{]|\breturn)\s*$/.test(full)
      )
        add(regex());
      else {
        add(c);
        i++;
      }
    }
    return { own, full };
  }

  code();
  return out;
}

const hasKey = (own: string, key: string): boolean =>
  new RegExp(`(^|,)\\s*${key}\\s*(:|,|$)`).test(own.trim());

/** The block writes in a source that carry no code. */
function uncoded(source: string): string[] {
  return braces(source)
    .filter(({ own, full }) => {
      if (hasKey(own, "reasonCode")) return false;
      if (hasKey(own, "blockedReason")) return true;
      if (
        /(^|,)\s*(status:\s*"blocked"|blocked:\s*true)\s*(,|$)/.test(own.trim())
      )
        return true;
      return (
        /(^|,)\s*status:[^,]*\?\s*"blocked"/.test(own.trim()) &&
        !/\breasonCode\b|\breviewBlock\(/.test(full)
      );
    })
    .map((l) => l.own.replace(/\s+/g, " ").trim());
}

/** Literals that only show a stored reason and write nothing. */
const READ_ONLY: Record<string, string> = {
  "system-cron-triage.ts": "blockedReason: task.blockedReason",
};

const files = [...new Glob("**/*.{ts,mjs}").scanSync({ cwd: import.meta.dir })]
  .filter((f) => !f.includes(".test.") && !f.includes("fixtures/"))
  .sort();

describe("the block write detector", () => {
  it.each([
    'const a = { status: "blocked" };',
    "const a = { blocked: true };",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    "const a = { blockedReason: `needs-review: ${q}` };",
    "const a = { blockedReason };",
    'const a = { status: ok ? "blocked" : "pending" };',
    'f(JSON.stringify({ status: "blocked", note: null }));',
    'const a = { ...(x ? { blockedReason: "y" } : {}), reasonCode: "z" };',
  ])("reports %s", (source) => {
    expect(uncoded(`${source}\nexport default a;`).length).toBeGreaterThan(0);
  });

  it.each([
    'const a = { status: "blocked", reasonCode: "needs_review" };',
    'const a = { blockedReason: "x{", reasonCode: "needs_review" };',
    'const a = { status: ok ? "blocked" : "pending", ...(ok ? { blockedReason: "x", reasonCode: "y" } : {}) };',
    'const a = { filter: t.status === "blocked", text: "blockedReason: x" };',
    "const a = { v: x ? t.blockedReason : null, re: /blocked: true}/ };",
  ])("accepts %s", (source) => {
    expect(uncoded(`${source}\nexport default a;`)).toEqual([]);
  });
});

describe("block writes in plugins/shipwright/scripts", () => {
  it("scans the writers", () => {
    expect(files).toContain("patrol-close.ts");
    expect(files).toContain("environments-scan.ts");
  });

  it("all send a reasonCode", () => {
    const found = files.flatMap((file) =>
      uncoded(readFileSync(join(import.meta.dir, file), "utf8"))
        .filter(
          (literal) =>
            !READ_ONLY[file] || !literal.includes(READ_ONLY[file] as string),
        )
        .map((literal) => `${file}: ${literal.slice(0, 160)}`),
    );
    expect(found).toEqual([]);
  });
});
