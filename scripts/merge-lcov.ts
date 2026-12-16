#!/usr/bin/env bun
// Merge lcov reports (one per test run) into a single report: usage
// `bun run scripts/merge-lcov.ts <out.info> <in.info>...`. Per source file,
// line (DA) hit counts are summed and the LF/LH totals recomputed. `bun test`
// reports functions only as FNF/FNH totals (no per-function records), so those
// cannot be summed exactly: the merged FNF/FNH are the per-file maximum across
// reports, a lower bound that never overstates coverage. Branch records are
// not produced by `bun test` and are dropped.

type Rec = { fnf: number; fnh: number; da: Map<number, number> };

export function mergeLcov(inputs: string[]): string {
  const files = new Map<string, Rec>();
  for (const content of inputs) {
    let cur: Rec | undefined;
    for (const line of content.split("\n")) {
      if (line.startsWith("SF:")) {
        const path = line.slice(3);
        cur = files.get(path);
        if (!cur) {
          cur = { fnf: 0, fnh: 0, da: new Map() };
          files.set(path, cur);
        }
      } else if (!cur) {
      } else if (line.startsWith("FNF:")) {
        cur.fnf = Math.max(cur.fnf, Number(line.slice(4)));
      } else if (line.startsWith("FNH:")) {
        cur.fnh = Math.max(cur.fnh, Number(line.slice(4)));
      } else if (line.startsWith("DA:")) {
        const [n, hits] = line.slice(3).split(",").map(Number);
        cur.da.set(n, (cur.da.get(n) ?? 0) + hits);
      }
    }
  }
  const out: string[] = [];
  for (const [path, r] of files) {
    const lines = [...r.da].sort((a, b) => a[0] - b[0]);
    out.push("TN:", `SF:${path}`, `FNF:${r.fnf}`, `FNH:${r.fnh}`);
    for (const [n, hits] of lines) out.push(`DA:${n},${hits}`);
    out.push(
      `LF:${lines.length}`,
      `LH:${lines.filter(([, h]) => h > 0).length}`,
      "end_of_record",
    );
  }
  return `${out.join("\n")}\n`;
}

if (import.meta.main) {
  const [outPath, ...ins] = process.argv.slice(2);
  if (!outPath || ins.length === 0) {
    console.error("usage: merge-lcov.ts <out.info> <in.info>...");
    process.exit(2);
  }
  const texts = await Promise.all(ins.map((p) => Bun.file(p).text()));
  await Bun.write(outPath, mergeLcov(texts));
}
