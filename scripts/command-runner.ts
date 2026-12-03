/**
 * scripts/command-runner.ts — the shared shape for scripts that build a list of
 * shell commands with a PURE builder and run it through an INJECTED exec.
 *
 * Keeping the builder pure and the exec injected is what makes the ordering of
 * a multi-step install unit-testable with no cluster and no network: a test
 * passes an exec that records argv instead of spawning. Used by
 * scripts/preview-env.ts.
 */

/** Which binary a command runs; `argv[0]` is the same name. */
export type CommandKind = "helm" | "kubectl";

export type Command = {
  kind: CommandKind;
  /** Full argv, including the binary name, so exec is a single spawn. */
  argv: string[];
  /** Human-readable step label, printed by the driver. */
  label: string;
};

/** Runs a single built command. Injected for testability. */
export type ExecFn = (argv: string[]) => void;

/**
 * Run the built sequence through the injected exec, printing each step under
 * `[tag]`. Returns what it ran. A throwing exec stops the sequence: a failed
 * step must not be followed by later steps that then fail for an unrelated,
 * confusing reason.
 */
export function runCommands(
  cmds: Command[],
  exec: ExecFn,
  tag = "run",
): Command[] {
  for (const cmd of cmds) {
    console.log(`\n[${tag}] ${cmd.label}`);
    console.log(`[${tag}] $ ${cmd.argv.join(" ")}`);
    exec(cmd.argv);
  }
  return cmds;
}
