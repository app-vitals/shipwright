/**
 * scripts/command-runner.unit.test.ts
 *
 * runCommands is the driver every command-list script runs through. Its two
 * promises are order and fail-fast: steps run in the order the builder gave,
 * and a failing step stops the sequence.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { type Command, runCommands } from "./command-runner.ts";

const CMDS: Command[] = [
  { kind: "helm", argv: ["helm", "dependency", "build", "c"], label: "deps" },
  { kind: "helm", argv: ["helm", "upgrade", "--install", "r"], label: "up" },
  { kind: "kubectl", argv: ["kubectl", "rollout", "status"], label: "wait" },
];

describe("runCommands", () => {
  let log: ReturnType<typeof spyOn>;
  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
  });

  it("executes every command in order through the injected exec", () => {
    const ran: string[][] = [];
    const result = runCommands(CMDS, (argv) => ran.push(argv));
    expect(ran).toEqual(CMDS.map((c) => c.argv));
    expect(result).toBe(CMDS);
  });

  it("propagates a failing command instead of continuing", () => {
    const ran: string[][] = [];
    expect(() =>
      runCommands(CMDS, (argv) => {
        ran.push(argv);
        if (argv.includes("dependency")) throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(ran).toEqual([CMDS[0]?.argv as string[]]);
  });

  it("prints each step's label and command line under the given tag", () => {
    runCommands(CMDS.slice(0, 1), () => {}, "preview");
    const printed = log.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(printed).toEqual([
      "\n[preview] deps",
      "[preview] $ helm dependency build c",
    ]);
  });

  it("runs nothing for an empty list", () => {
    let calls = 0;
    expect(runCommands([], () => calls++)).toEqual([]);
    expect(calls).toBe(0);
  });
});
