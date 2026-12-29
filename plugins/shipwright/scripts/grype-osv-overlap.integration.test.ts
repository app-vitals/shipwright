import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "grype-osv-overlap.ts");
const dir = mkdtempSync(join(tmpdir(), "grype-osv-overlap-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const match = {
  vulnerability: { id: "CVE-2026-0001" },
  artifact: { name: "left-pad", version: "1.0.0", type: "npm" },
};

async function write(name: string, value: unknown): Promise<string> {
  const path = join(dir, name);
  await Bun.write(path, JSON.stringify(value));
  return path;
}

async function run(...args: string[]) {
  const proc = Bun.spawn([process.execPath, SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: await proc.exited,
    stdout: await new Response(proc.stdout).text(),
  };
}

describe("grype-osv-overlap CLI", () => {
  test("writes the filtered report when the osv report is readable", async () => {
    const out = join(dir, "filtered.json");
    const res = await run(
      await write("grype.json", { matches: [match] }),
      await write("osv.json", { results: [] }),
      await write("prior.json", { findings: [] }),
      out,
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ dropped: 1, held: [] });
    expect(await Bun.file(out).json()).toEqual({ matches: [] });
  });

  test("keeps every match when the osv report file is missing", async () => {
    const out = join(dir, "unfiltered.json");
    const res = await run(
      await write("grype.json", { matches: [match] }),
      join(dir, "absent.json"),
      await write("prior.json", { findings: [] }),
      out,
    );
    expect(res.code).toBe(0);
    expect(await Bun.file(out).json()).toEqual({ matches: [match] });
  });

  test("exits 1 on an unreadable grype report and 2 on missing arguments", async () => {
    const prior = await write("prior.json", { findings: [] });
    const failed = await run(
      join(dir, "absent.json"),
      prior,
      prior,
      join(dir, "never.json"),
    );
    expect(failed.code).toBe(1);
    expect((await run()).code).toBe(2);
  });
});
