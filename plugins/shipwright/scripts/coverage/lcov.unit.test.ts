import { expect, test } from "bun:test";
import { parseLcov } from "./lcov.ts";

const LCOV = `TN:
SF:src/a.ts
FNF:2
FNH:1
BRF:4
BRH:3
LF:10
LH:8
end_of_record
SF:src/b.ts
FNF:1
FNH:1
LF:5
LH:5
end_of_record
`;

test("parseLcov sums LF/LH across SF records", () => {
  const r = parseLcov(LCOV);
  expect(r?.tool).toBe("lcov");
  expect(r?.lines).toEqual({ covered: 13, total: 15 });
  expect(r?.functions).toEqual({ covered: 2, total: 3 });
  expect(r?.branches).toEqual({ covered: 3, total: 4 });
});

test("parseLcov omits branches/functions when no records report them", () => {
  const r = parseLcov("SF:a\nLF:2\nLH:1\nend_of_record\n");
  expect(r?.lines).toEqual({ covered: 1, total: 2 });
  expect(r && "branches" in r).toBe(false);
  expect(r && "functions" in r).toBe(false);
});

test("parseLcov handles CRLF and returns null without SF records", () => {
  expect(parseLcov("SF:a\r\nLF:2\r\nLH:2\r\n")?.lines.total).toBe(2);
  expect(parseLcov("nothing here")).toBeNull();
});

import { parseLcovUnion } from "./lcov.ts";

const da = (sf: string, rows: string[]) =>
  `SF:${sf}\n${rows.map((r) => `DA:${r}`).join("\n")}\nend_of_record\n`;

test("union: disjoint covered lines add up", () => {
  const r = parseLcovUnion([
    da("a.ts", ["1,1", "2,0", "3,0"]),
    da("a.ts", ["1,0", "2,1", "3,0"]),
  ]);
  expect(r?.lines).toEqual({ covered: 2, total: 3 });
});

test("union: overlapping covered lines count once", () => {
  const r = parseLcovUnion([da("a.ts", ["1,2", "2,1"]), da("a.ts", ["1,5", "2,0"])]);
  expect(r?.lines).toEqual({ covered: 2, total: 2 });
});

test("union: different files sum; single input matches", () => {
  const r = parseLcovUnion([da("a.ts", ["1,1"]), da("b.ts", ["1,0"])]);
  expect(r?.lines).toEqual({ covered: 1, total: 2 });
  expect(parseLcovUnion([da("a.ts", ["1,1", "2,0"])])?.lines).toEqual({ covered: 1, total: 2 });
  expect(parseLcovUnion(["nothing"])).toBeNull();
});

test("union: branches and functions union", () => {
  const a = "SF:a\nFN:1,f\nFN:5,g\nFNDA:1,f\nFNDA:0,g\nBRDA:1,0,0,1\nBRDA:1,0,1,-\nDA:1,1\nend_of_record\n";
  const b = "SF:a\nFN:1,f\nFN:5,g\nFNDA:0,f\nFNDA:3,g\nBRDA:1,0,0,0\nBRDA:1,0,1,2\nDA:1,0\nend_of_record\n";
  const r = parseLcovUnion([a, b]);
  expect(r?.functions).toEqual({ covered: 2, total: 2 });
  expect(r?.branches).toEqual({ covered: 2, total: 2 });
});

test("union: files without DA fall back to LF/LH sums", () => {
  const r = parseLcovUnion(["SF:a\nLF:4\nLH:2\nend_of_record\n", "SF:b\nLF:1\nLH:1\nend_of_record\n"]);
  expect(r?.lines).toEqual({ covered: 3, total: 5 });
});

test("union: exclusions drop files across reports and scan is reported", () => {
  const ex = (p: string) => p.endsWith(".test.ts");
  const r = parseLcovUnion(
    [
      `${da("a.ts", ["1,1"])}SF:x.test.ts\nLF:7\nend_of_record\n`,
      `${da("a.ts", ["2,1"])}SF:x.test.ts\nLF:9\nend_of_record\n`,
    ],
    ex,
  );
  expect(r?.lines).toEqual({ covered: 2, total: 2 });
  expect(r?.excludedLines).toBe(9);
  expect(r?.paths).toEqual(["a.ts", "x.test.ts"]);
});
