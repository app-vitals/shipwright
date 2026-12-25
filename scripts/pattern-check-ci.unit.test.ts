import { describe, expect, it } from "bun:test";
import {
  assertReadOnly,
  type CheckOutput,
  errorLines,
  escapeData,
  escapeProperty,
  reportLines,
  summaryMarkdown,
  totalsLine,
} from "./pattern-check-ci.ts";

const clean: CheckOutput = {
  patternsDeclared: 2,
  patterns: [
    {
      id: "alpha",
      new: [],
      known: [{ file: "a.ts", line: 1, snippet: "x" }],
      stale: [],
    },
    { id: "beta", new: [], known: [], stale: [] },
  ],
  totals: { new: 0, known: 1, stale: 0 },
};

const withNew: CheckOutput = {
  patternsDeclared: 1,
  patterns: [
    {
      id: "task-column-bucket-single-home",
      new: [
        {
          file: "admin/src/zz_seed.ts",
          line: 3,
          snippet: "export function bucketTaskColumn() {}",
        },
      ],
      known: [],
      stale: [],
    },
  ],
  totals: { new: 1, known: 0, stale: 0 },
};

const withStale: CheckOutput = {
  patternsDeclared: 1,
  patterns: [
    {
      id: "handler-layering",
      new: [],
      known: [],
      stale: [{ file: "agent/src/old.ts", snippet: "gone" }],
    },
  ],
  totals: { new: 0, known: 0, stale: 1 },
};

describe("escapeData", () => {
  it("escapes percent, carriage return and line feed", () => {
    expect(escapeData("100%\r\nnext")).toBe("100%25%0D%0Anext");
  });

  it("leaves colons and commas alone in message data", () => {
    expect(escapeData("a:b,c")).toBe("a:b,c");
  });

  it("escapes percent first so escapes are not double-encoded", () => {
    expect(escapeData("%0A")).toBe("%250A");
  });
});

describe("escapeProperty", () => {
  it("also escapes colon and comma", () => {
    expect(escapeProperty("a,b:c.ts")).toBe("a%2Cb%3Ac.ts");
  });

  it("escapes the base data characters too", () => {
    expect(escapeProperty("50%\n")).toBe("50%25%0A");
  });
});

describe("reportLines", () => {
  it("is empty for a clean run", () => {
    expect(reportLines(clean)).toEqual([]);
  });

  it("emits one error annotation per new violation with file, line and title", () => {
    expect(reportLines(withNew)).toEqual([
      "::error file=admin/src/zz_seed.ts,line=3,title=task-column-bucket-single-home::New violation of task-column-bucket-single-home at admin/src/zz_seed.ts:3: export function bucketTaskColumn() {}",
    ]);
  });

  it("emits a stale annotation that names the pattern and file but no line", () => {
    const [line] = reportLines(withStale);
    expect(line).toBe(
      "::error file=agent/src/old.ts,title=handler-layering::Stale baseline entry for handler-layering in agent/src/old.ts. The violation is gone; run pattern-check with --update-baseline and commit the baseline.",
    );
    expect(line).not.toContain("line=");
  });

  it("escapes a snippet that tries to inject a workflow command", () => {
    const hostile: CheckOutput = {
      patternsDeclared: 1,
      patterns: [
        {
          id: "p",
          new: [
            {
              file: "x.ts",
              line: 1,
              snippet: "bad\n::add-mask::secret%value",
            },
          ],
          known: [],
          stale: [],
        },
      ],
      totals: { new: 1, known: 0, stale: 0 },
    };
    const lines = reportLines(hostile);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).toContain("bad%0A::add-mask::secret%25value");
    expect(lines[0].startsWith("::error ")).toBe(true);
  });

  it("escapes commas and colons in the file property", () => {
    const odd: CheckOutput = {
      patternsDeclared: 1,
      patterns: [
        {
          id: "p",
          new: [{ file: "a,b:c.ts", line: 2, snippet: "s" }],
          known: [],
          stale: [],
        },
      ],
      totals: { new: 1, known: 0, stale: 0 },
    };
    expect(reportLines(odd)[0]).toStartWith(
      "::error file=a%2Cb%3Ac.ts,line=2,title=p::",
    );
  });
});

describe("errorLines", () => {
  it("emits one error annotation per load error", () => {
    expect(errorLines(["bad pattern A", "bad pattern B"])).toEqual([
      "::error title=pattern-check::bad pattern A",
      "::error title=pattern-check::bad pattern B",
    ]);
  });

  it("escapes a multi-line error message onto one line", () => {
    const [line] = errorLines(["first\nsecond"]);
    expect(line).toBe("::error title=pattern-check::first%0Asecond");
  });
});

describe("totalsLine", () => {
  it("prints one line of counts", () => {
    expect(totalsLine(clean)).toBe(
      "pattern-check: 2 pattern(s), 0 new, 1 known, 0 stale",
    );
  });
});

describe("summaryMarkdown", () => {
  it("says the check passed on a clean run", () => {
    const md = summaryMarkdown(clean);
    expect(md).toContain("Pattern check passed");
    expect(md).toContain("| alpha |");
  });

  it("lists new violations in a code span and flags the failure", () => {
    const md = summaryMarkdown(withNew);
    expect(md).toContain("Pattern check failed");
    expect(md).toContain("`admin/src/zz_seed.ts:3`");
    expect(md).toContain("`export function bucketTaskColumn() {}`");
  });

  it("strips backticks and newlines from snippets", () => {
    const tricky: CheckOutput = {
      patternsDeclared: 1,
      patterns: [
        {
          id: "p",
          new: [{ file: "x.ts", line: 1, snippet: "a `b`\n| c" }],
          known: [],
          stale: [],
        },
      ],
      totals: { new: 1, known: 0, stale: 0 },
    };
    const md = summaryMarkdown(tricky);
    const row = md.split("\n").find((l) => l.includes("x.ts:1")) ?? "";
    expect(row).not.toContain("`b`");
    expect(row).not.toContain("\n");
    expect(row).toContain("'b'");
  });

  it("reports load errors when there is no output", () => {
    const md = summaryMarkdown(null, ["bad pattern A"]);
    expect(md).toContain("Pattern check could not run");
    expect(md).toContain("bad pattern A");
  });
});

describe("assertReadOnly", () => {
  it("accepts the default read-only options", () => {
    expect(() => assertReadOnly({ update: false, init: false })).not.toThrow();
  });

  it("refuses flags that would rewrite baselines", () => {
    expect(() => assertReadOnly({ update: true, init: false })).toThrow(
      /read-only/,
    );
    expect(() => assertReadOnly({ update: false, init: true })).toThrow(
      /read-only/,
    );
  });
});
