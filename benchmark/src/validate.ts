/** `task benchmark:validate -- {set-id}` */
import { loadSet, SETS_DIR } from "./set-loader.ts";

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
  const [setId, ...extra] = args;
  if (setId === undefined || extra.length > 0) {
    err("usage: task benchmark:validate -- {set-id}");
    return 2;
  }
  const result = loadSet(setId, setsDir);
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
