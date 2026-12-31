/**
 * duplication-tasks CLI — the contract duplication-fix relies on: a candidates
 * JSON file or stdin in, the task array out, exit 2 on bad input.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "duplication-tasks.ts");

const INPUT = JSON.stringify({
  repo: "acme/widgets",
  candidates: [
    {
      fingerprint: "a1b2c3d4e5f6",
      description: "Retry with backoff",
      files: Array.from({ length: 22 }, (_, i) => `src/f${i}.ts:1 - loop`),
      proposedShape: "one shared helper",
      proposedPattern: null,
      route: "plan",
    },
  ],
});

function run(args: string[], stdin = "") {
  const r = Bun.spawnSync(["bun", SCRIPT, ...args], {
    stdin: Buffer.from(stdin),
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
  };
}

describe("duplication-tasks CLI", () => {
  it("reads a file and prints the chain for the requested week", () => {
    const dir = mkdtempSync(join(tmpdir(), "duplication-tasks-"));
    try {
      const file = join(dir, "input.json");
      writeFileSync(file, INPUT);
      const r = run([file, "--week", "2026-W48"]);
      expect(r.code).toBe(0);
      const tasks = JSON.parse(r.out) as { id: string; description: string }[];
      expect(tasks.map((t) => t.id)).toEqual([
        "duplication-a1b2c3d4-widgets-2026-W48-plan",
      ]);
      expect(tasks[0].description).toContain("(+2 more");
      expect(tasks[0].description).toContain("Verdict: real debt");
      expect(tasks[0].description).toMatch(/Recommendation: .+ because /);
      expect(tasks[0]).toMatchObject({ complexity: 5, model: "opus" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads stdin and defaults to the current ISO week", () => {
    const r = run(["-"], INPUT);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)[0].id).toMatch(/-\d{4}-W\d{2}-plan$/);
  });

  it("continues a partly filed chain from existing, noting it on stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "duplication-tasks-"));
    try {
      const file = join(dir, "existing.json");
      writeFileSync(
        file,
        JSON.stringify([
          {
            id: "duplication-a1b2c3d4-widgets-2026-W40-pattern",
            status: "done",
          },
        ]),
      );
      const r = run(["-", "--week", "2026-W48", "--existing", file], INPUT);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).map((t: { id: string }) => t.id)).toEqual([
        "duplication-a1b2c3d4-widgets-2026-W40-plan",
      ]);
      expect(r.err).toContain("Continuing a1b2c3d4e5f6");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints one fix task for a small candidate", () => {
    const input = JSON.parse(INPUT);
    Object.assign(input.candidates[0], {
      route: "auto",
      size: "small",
      helper: "retry in src/lib/retry.ts",
      coexist: [["src/a.ts:1"], ["src/b.ts:2"]],
    });
    const r = run(["-", "--week", "2026-W48"], JSON.stringify(input));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).map((t: { id: string }) => t.id)).toEqual([
      "duplication-a1b2c3d4-widgets-2026-W48-fix",
    ]);
  });

  it.each([
    ["a malformed --week", ["--week", "48"], INPUT, "--week"],
    ["input without candidates", [], '{"repo":"acme/widgets"}', "candidates"],
    ["--existing with no file", ["--existing"], INPUT, "--existing"],
  ])("exits 2 on %s", (_name, args, stdin, message) => {
    const r = run(args, stdin);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain(message);
  });
});
