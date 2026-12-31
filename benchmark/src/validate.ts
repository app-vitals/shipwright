/** `task benchmark:validate -- {set-id} [--sets-dir DIR]` */
import { parseArgs } from "node:util";
import { loadSet, SETS_DIR } from "./set-loader.ts";

const USAGE = "usage: task benchmark:validate -- {set-id} [--sets-dir DIR]";

function parseOptions(args: string[], setsDir: string) {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { "sets-dir": { type: "string" } },
      allowPositionals: true,
    });
    const [setId, ...extra] = positionals;
    const dir = values["sets-dir"] ?? setsDir;
    if (setId === undefined || extra.length > 0 || dir === "") return undefined;
    return { setId, dir };
  } catch {
    return undefined;
  }
}

export function validateCommand(
  args: string[],
  {
    setsDir = SETS_DIR,
    out = console.log,
    err = console.error,
  }: {
    setsDir?: string;
    out?: (line: string) => void;
    err?: (line: string) => void;
  } = {},
): number {
  const options = parseOptions(args, setsDir);
  if (!options) {
    err(USAGE);
    return 2;
  }
  const { setId, dir } = options;
  const result = loadSet(setId, dir);
  if (!result.ok) {
    for (const v of result.violations)
      err(`${v.file}: ${v.field}: ${v.message}`);
    err(`${result.violations.length} violation(s)`);
    return 1;
  }
  const { cases } = result;
  const count = (values: string[], keys: string[]) =>
    keys
      .map((key) => `${key} ${values.filter((v) => v === key).length}`)
      .join(", ");
  out(`${setId}: valid, ${cases.length} case(s)`);
  out(
    `by kind: ${count(
      cases.map((c) => c.kind),
      ["defect", "clean"],
    )}`,
  );
  out(
    `by split: ${count(
      cases.map((c) => c.split ?? "open"),
      ["open", "holdout"],
    )}`,
  );
  return 0;
}

if (import.meta.main) process.exit(validateCommand(process.argv.slice(2)));
