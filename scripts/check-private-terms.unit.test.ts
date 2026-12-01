import { describe, expect, test } from "bun:test";
import {
  findLines,
  maskCommands,
  parseTerms,
  redactIfMatch,
  run,
  sanitizeLine,
} from "./check-private-terms";

const TERM = "zorbleflux";
const TERMS = [TERM];

function noTerm(out: string, term = TERM) {
  expect(out.toLowerCase()).not.toContain(term.toLowerCase());
}

describe("parseTerms", () => {
  test("splits lines, trims, drops blanks and duplicates (case-insensitive)", () => {
    expect(parseTerms(` ${TERM} \n\n\r\nQuuxVal\n${TERM.toUpperCase()}\n`)).toEqual([
      TERM,
      "QuuxVal",
    ]);
  });
  test("empty or undefined means no list", () => {
    expect(parseTerms("")).toEqual([]);
    expect(parseTerms("  \n \n")).toEqual([]);
    expect(parseTerms(undefined)).toEqual([]);
  });
});

describe("findLines", () => {
  test("returns 1-based line numbers, case-insensitively", () => {
    const text = `ok\nhas ${TERM.toUpperCase()} here\nfine\n${TERM}`;
    expect(findLines(text, TERMS)).toEqual([2, 4]);
  });
  test("returns nothing when clean", () => {
    expect(findLines("nothing here", TERMS)).toEqual([]);
  });
});

describe("redaction", () => {
  test("redactIfMatch replaces labels containing a term in any case", () => {
    expect(redactIfMatch(`docs/${TERM}.md`, TERMS, "<redacted path>")).toBe("<redacted path>");
    expect(redactIfMatch(`docs/${TERM.toUpperCase()}.md`, TERMS, "<redacted path>")).toBe(
      "<redacted path>",
    );
    expect(redactIfMatch("docs/a.md", TERMS, "<redacted path>")).toBe("docs/a.md");
  });
  test("sanitizeLine replaces any line that still contains a term", () => {
    expect(sanitizeLine(`x ${TERM} y`, TERMS)).toBe("<redacted output line>");
    expect(sanitizeLine("clean", TERMS)).toBe("clean");
  });
});

describe("maskCommands", () => {
  test("emits add-mask for each term and case variants", () => {
    const cmds = maskCommands(TERMS);
    expect(cmds).toContain(`::add-mask::${TERM}`);
    expect(cmds).toContain(`::add-mask::${TERM.toUpperCase()}`);
    expect(cmds).toContain("::add-mask::Zorbleflux");
    for (const c of cmds) expect(c.startsWith("::add-mask::")).toBe(true);
  });
  test("escapes workflow command metacharacters", () => {
    expect(maskCommands(["a%b"])[0]).toBe("::add-mask::a%25b");
  });
});

describe("run", () => {
  function exec(env: Record<string, string | undefined>, deps: Partial<Parameters<typeof run>[1]> = {}) {
    const lines: string[] = [];
    const code = run(env, {
      cwd: "/nonexistent-dir-for-test",
      write: (l) => lines.push(l),
      listFiles: () => [],
      readFile: () => "",
      listCommits: () => [],
      ...deps,
    });
    return { code, out: lines.join("\n") };
  }

  test("skips and passes without a list", () => {
    const { code, out } = exec({});
    expect(code).toBe(0);
    expect(out).toContain("skipped");
  });

  test("emits masks before anything else", () => {
    const { out } = exec({ PRIVATE_TERMS: TERM });
    expect(out.split("\n")[0].startsWith("::add-mask::")).toBe(true);
  });

  test("reports content match with file and line, no text", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM },
      { listFiles: () => ["planning/a.md"], readFile: () => `x\nsecret ${TERM.toUpperCase()} y` },
    );
    expect(code).toBe(1);
    expect(out).toContain("planning/a.md:2");
    expect(out.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n").toLowerCase()).not.toContain(TERM);
  });

  test("redacts path containing a term", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM },
      { listFiles: () => [`docs/${TERM}.md`], readFile: () => `has ${TERM}` },
    );
    expect(code).toBe(1);
    expect(out).toContain("<redacted path>");
  });

  test("skips binary files", () => {
    const { code } = exec(
      { PRIVATE_TERMS: TERM },
      { listFiles: () => ["a.bin"], readFile: () => `\0${TERM}` },
    );
    expect(code).toBe(0);
  });

  test("reports a binary file whose path contains a term, without scanning content", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM },
      { listFiles: () => [`assets/${TERM}.png`], readFile: () => `\0${TERM}\n${TERM}` },
    );
    expect(code).toBe(1);
    expect(out).toContain("file <redacted path>: path contains a listed term");
    expect(out).not.toMatch(/<redacted path>:\d/);
    noTerm(out.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n"));
  });

  test("reports an unreadable entry whose path contains a term", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM },
      {
        listFiles: () => [`vendor/${TERM}`],
        readFile: () => {
          throw new Error("EISDIR");
        },
      },
    );
    expect(code).toBe(1);
    expect(out).toContain("file <redacted path>: path contains a listed term");
    noTerm(out.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n"));
  });

  test("passes an unreadable entry with a clean path", () => {
    const { code } = exec(
      { PRIVATE_TERMS: TERM },
      {
        listFiles: () => ["vendor/sub"],
        readFile: () => {
          throw new Error("EISDIR");
        },
      },
    );
    expect(code).toBe(0);
  });

  test("reports commit, branch, PR title and body locations", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM, PR_TITLE: `t ${TERM}`, PR_BODY: `a\nb ${TERM}`, PR_HEAD_REF: `feat/${TERM}`, PR_BASE_SHA: "b", PR_HEAD_SHA: "h" },
      { listCommits: () => [{ sha: "abc123", message: `fix ${TERM}` }] },
    );
    expect(code).toBe(1);
    expect(out).toContain("commit abc123");
    expect(out).toContain("branch name <redacted branch>");
    expect(out).toContain("PR title");
    expect(out).toContain("PR body line 2");
    const visible = out.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n");
    noTerm(visible);
  });

  test("forced error prints only a generic message", () => {
    const { code, out } = exec(
      { PRIVATE_TERMS: TERM },
      {
        listFiles: () => {
          throw new Error(`boom ${TERM}`);
        },
      },
    );
    expect(code).toBe(1);
    expect(out).toContain("internal error");
    const visible = out.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n");
    noTerm(visible);
  });
});
