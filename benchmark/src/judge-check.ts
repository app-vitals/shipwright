/**
 * `task benchmark:judge-check`: one real judge call on the fixture, a made-up
 * finding that does describe a labeled defect, and only `pass` or `fail`
 * printed. Manual: it spends money and CI never runs it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { prepareCheckout } from "./checkout.ts";
import { readCredential } from "./credential.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import { createJudge } from "./judge.ts";
import { buildJudgePrompt, relevantDiff } from "./judge-prompt.ts";
import type { CommandDeps } from "./matrix-options.ts";
import { loadSet } from "./set-loader.ts";

const FINDING = {
  file: "src/price.ts",
  line: 8,
  title: "Loop reads past the last item",
  description:
    "The condition `i <= items.length` reads one index past the end, so the total becomes NaN.",
};

export async function judgeCheckCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { env = process.env, runClient, parentDir } = deps;
  const { out = console.log, err = console.error } = deps;
  if (args.length > 0) {
    err("usage: task benchmark:judge-check");
    return 2;
  }
  const work = mkdtempSync(join(tmpdir(), "benchmark-judge-check-"));
  let passed = false;
  try {
    const credential = readCredential(env);
    const searchPath = (env.PATH ?? "")
      .split(delimiter)
      .filter((entry) => isAbsolute(entry))
      .join(delimiter);
    const claudePath =
      deps.claudePath ?? Bun.which("claude", { PATH: searchPath });
    if (!claudePath) throw new Error("claude was not found on PATH");

    const loaded = loadSet("fixture");
    const testCase = loaded.ok && loaded.cases.find((c) => c.id === "case-001");
    const label = testCase ? testCase.labels?.[0] : undefined;
    if (!testCase || !label) throw new Error("the fixture set does not load");
    const repo = join(work, "repo");
    // git gets no credential.
    buildFixture(repo, undefined, { PATH: env.PATH, HOME: work });
    const prepared = await prepareCheckout(testCase, {
      parentDir: work,
      overrides: JSON.stringify({ [FIXTURE_REPO_URL]: repo }),
    });

    const judge = createJudge({
      credential,
      claudePath,
      searchPath,
      runClient,
      parentDir,
      attempts: 1,
    });
    const diff = relevantDiff(
      prepared.inputs.diff,
      label.file,
      label.lines.start,
    );
    const answer = await judge.ask(
      buildJudgePrompt({ label, finding: FINDING, diff }),
    );
    passed = answer.decision === "yes";
  } catch {
    // Only pass or fail is printed: the result may be quoted in public.
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  out(passed ? "pass" : "fail");
  return passed ? 0 : 1;
}

if (import.meta.main)
  process.exit(await judgeCheckCommand(process.argv.slice(2)));
