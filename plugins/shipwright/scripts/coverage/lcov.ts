/**
 * plugins/shipwright/scripts/coverage/lcov.ts
 *
 * Parses LCOV content (SF/LF/LH/BRF/BRH/FNF/FNH records) into normalized
 * counts. Ported from the repo coverage gate so the plugin ships standalone.
 */

import type { NormalizedCoverage } from "./types.ts";

function num(line: string, prefixLength: number): number {
  const n = Number.parseInt(line.slice(prefixLength), 10);
  return Number.isNaN(n) ? 0 : n;
}

export interface LcovScan {
  /** Total LF of files dropped by the exclusion predicate. */
  excludedLines: number;
  /** Every SF path seen, excluded or not. */
  paths: string[];
}

/**
 * With `exclude`, files whose SF path matches are left out of every count and
 * the result also carries an LcovScan. Without it the result is unchanged.
 */
export function parseLcov(
  content: string,
  exclude?: (path: string) => boolean,
): (NormalizedCoverage & Partial<LcovScan>) | null {
  let files = 0;
  let skipping = false;
  let excludedLines = 0;
  const paths: string[] = [];
  let lf = 0;
  let lh = 0;
  let brf = 0;
  let brh = 0;
  let fnf = 0;
  let fnh = 0;
  let hasBranches = false;
  let hasFunctions = false;

  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      files++;
      const path = line.slice(3);
      paths.push(path);
      skipping = exclude?.(path) ?? false;
    } else if (skipping) {
      if (line.startsWith("LF:")) excludedLines += num(line, 3);
    } else if (line.startsWith("LF:")) {
      lf += num(line, 3);
    } else if (line.startsWith("LH:")) {
      lh += num(line, 3);
    } else if (line.startsWith("BRF:")) {
      brf += num(line, 4);
      hasBranches = true;
    } else if (line.startsWith("BRH:")) {
      brh += num(line, 4);
    } else if (line.startsWith("FNF:")) {
      fnf += num(line, 4);
      hasFunctions = true;
    } else if (line.startsWith("FNH:")) {
      fnh += num(line, 4);
    }
  }

  if (files === 0) return null;

  const result: NormalizedCoverage & Partial<LcovScan> = {
    lines: { covered: lh, total: lf },
    tool: "lcov",
  };
  if (exclude) {
    result.excludedLines = excludedLines;
    result.paths = paths;
  }
  if (hasBranches) result.branches = { covered: brh, total: brf };
  if (hasFunctions) result.functions = { covered: fnh, total: fnf };
  return result;
}

/** Per-file accumulator used to union lcov records across reports. */
interface FileRecord {
  da: Map<number, number>;
  lf: number;
  lh: number;
  brda: Map<string, number>;
  brf: number;
  brh: number;
  fn: Map<string, number>;
  fnf: number;
  fnh: number;
  hasBranches: boolean;
  hasFunctions: boolean;
}

function newRecord(): FileRecord {
  return {
    da: new Map(),
    lf: 0,
    lh: 0,
    brda: new Map(),
    brf: 0,
    brh: 0,
    fn: new Map(),
    fnf: 0,
    fnh: 0,
    hasBranches: false,
    hasFunctions: false,
  };
}

function bump(map: Map<string | number, number>, key: string | number, hits: number) {
  map.set(key, Math.max(map.get(key) ?? 0, hits));
}

/**
 * Unions lcov reports by (SF path, DA line): a line covered in any report
 * counts once. BRDA and FN/FNDA records union the same way. A file record
 * without DA/BRDA/FN detail falls back to summing its LF/LH, BRF/BRH and
 * FNF/FNH totals (it cannot be unioned). Excluded files are left out of every
 * count; `excludedLines` takes the largest LF seen per excluded path.
 */
export function parseLcovUnion(
  contents: string[],
  exclude?: (path: string) => boolean,
): (NormalizedCoverage & Partial<LcovScan>) | null {
  const records = new Map<string, FileRecord[]>();
  const excludedLf = new Map<string, number>();
  const paths = new Set<string>();

  for (const content of contents) {
    let rec: FileRecord | null = null;
    let excludedPath: string | null = null;
    // Records of one report are kept per-report so fallback totals sum
    // across reports while detailed records union.
    for (const raw of content.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("SF:")) {
        const path = line.slice(3);
        paths.add(path);
        if (exclude?.(path)) {
          rec = null;
          excludedPath = path;
          excludedLf.set(path, excludedLf.get(path) ?? 0);
        } else {
          excludedPath = null;
          rec = newRecord();
          const list = records.get(path) ?? [];
          list.push(rec);
          records.set(path, list);
        }
      } else if (excludedPath !== null) {
        if (line.startsWith("LF:")) {
          excludedLf.set(
            excludedPath,
            Math.max(excludedLf.get(excludedPath) ?? 0, num(line, 3)),
          );
        }
      } else if (!rec) {
        continue;
      } else if (line.startsWith("DA:")) {
        const [ln, hits] = line.slice(3).split(",");
        const n = Number.parseInt(ln ?? "", 10);
        if (!Number.isNaN(n))
          bump(rec.da as Map<string | number, number>, n, Number.parseInt(hits ?? "0", 10) || 0);
      } else if (line.startsWith("LF:")) {
        rec.lf += num(line, 3);
      } else if (line.startsWith("LH:")) {
        rec.lh += num(line, 3);
      } else if (line.startsWith("BRDA:")) {
        const [ln, block, br, taken] = line.slice(5).split(",");
        const hits = taken === "-" ? 0 : Number.parseInt(taken ?? "0", 10) || 0;
        bump(rec.brda, `${ln},${block},${br}`, hits);
        rec.hasBranches = true;
      } else if (line.startsWith("BRF:")) {
        rec.brf += num(line, 4);
        rec.hasBranches = true;
      } else if (line.startsWith("BRH:")) {
        rec.brh += num(line, 4);
      } else if (line.startsWith("FN:")) {
        const name = line.slice(3).split(",").slice(1).join(",");
        bump(rec.fn as Map<string | number, number>, name, 0);
        rec.hasFunctions = true;
      } else if (line.startsWith("FNDA:")) {
        const [hits, ...rest] = line.slice(5).split(",");
        bump(rec.fn as Map<string | number, number>, rest.join(","), Number.parseInt(hits ?? "0", 10) || 0);
      } else if (line.startsWith("FNF:")) {
        rec.fnf += num(line, 4);
        rec.hasFunctions = true;
      } else if (line.startsWith("FNH:")) {
        rec.fnh += num(line, 4);
      }
    }
  }

  if (paths.size === 0) return null;

  const lines = { covered: 0, total: 0 };
  const branches = { covered: 0, total: 0 };
  const functions = { covered: 0, total: 0 };
  let hasBranches = false;
  let hasFunctions = false;

  for (const list of records.values()) {
    const da = new Map<number, number>();
    const brda = new Map<string, number>();
    const fn = new Map<string, number>();
    for (const r of list) {
      if (r.da.size > 0) {
        for (const [k, v] of r.da) da.set(k, Math.max(da.get(k) ?? 0, v));
      } else {
        lines.total += r.lf;
        lines.covered += r.lh;
      }
      if (r.hasBranches) hasBranches = true;
      if (r.hasFunctions) hasFunctions = true;
      if (r.brda.size > 0) {
        for (const [k, v] of r.brda) brda.set(k, Math.max(brda.get(k) ?? 0, v));
      } else {
        branches.total += r.brf;
        branches.covered += r.brh;
      }
      if (r.fn.size > 0) {
        for (const [k, v] of r.fn) fn.set(k, Math.max(fn.get(k) ?? 0, v));
      } else {
        functions.total += r.fnf;
        functions.covered += r.fnh;
      }
    }
    lines.total += da.size;
    for (const v of da.values()) if (v > 0) lines.covered++;
    branches.total += brda.size;
    for (const v of brda.values()) if (v > 0) branches.covered++;
    functions.total += fn.size;
    for (const v of fn.values()) if (v > 0) functions.covered++;
  }

  const result: NormalizedCoverage & Partial<LcovScan> = { lines, tool: "lcov" };
  if (exclude) {
    result.excludedLines = [...excludedLf.values()].reduce((a, b) => a + b, 0);
    result.paths = [...paths];
  }
  if (hasBranches) result.branches = branches;
  if (hasFunctions) result.functions = functions;
  return result;
}
