import { expect, test } from "bun:test";
import { mergeLcov } from "./merge-lcov";

const rec = (path: string, da: string[], fnf: number, fnh: number) =>
  [
    "TN:",
    `SF:${path}`,
    `FNF:${fnf}`,
    `FNH:${fnh}`,
    ...da,
    "end_of_record",
  ].join("\n");

test("sums line hits per file and recomputes totals", () => {
  const out = mergeLcov([
    rec("a.ts", ["DA:1,1", "DA:2,0"], 2, 1),
    rec("a.ts", ["DA:1,0", "DA:2,3"], 2, 2),
  ]);
  expect(out).toContain("DA:1,1");
  expect(out).toContain("DA:2,3");
  expect(out).toContain("LF:2");
  expect(out).toContain("LH:2");
  expect(out.match(/SF:a\.ts/g)?.length).toBe(1);
});

test("function totals take the per-file maximum, never a sum", () => {
  const out = mergeLcov([
    rec("a.ts", ["DA:1,1"], 3, 1),
    rec("a.ts", ["DA:1,1"], 3, 2),
  ]);
  expect(out).toContain("FNF:3");
  expect(out).toContain("FNH:2");
});

test("keeps files that appear in only one report", () => {
  const out = mergeLcov([
    rec("a.ts", ["DA:1,1"], 1, 1),
    rec("b.ts", ["DA:1,1"], 1, 0),
  ]);
  expect(out).toContain("SF:a.ts");
  expect(out).toContain("SF:b.ts");
});
