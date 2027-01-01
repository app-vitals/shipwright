/**
 * `task benchmark:check-reviewer -- {reviewer-id}`: whether a registered
 * reviewer answers one fixture case with valid review contract output, and if
 * not, each field that is missing or malformed. No record is kept. Manual: it
 * calls a real model, which costs money.
 */
import { parseArgs } from "node:util";
import { runFixtureUnit } from "./fixture-unit.ts";
import { parseContract } from "./launch-response.ts";
import { type CommandDeps, parseMatrixOptions } from "./matrix-options.ts";
import type { Attempt } from "./record.ts";
import { outputViolations } from "./review-output.ts";
import { CONTRACT_FAILURE } from "./run-unit.ts";

const USAGE =
  "usage: task benchmark:check-reviewer -- {reviewer-id} [--models A] [--max-budget-usd X]";

type Judged = Pick<Attempt, "error" | "rawResponse">;

const isInvalid = ({ error }: Judged) =>
  error?.startsWith(CONTRACT_FAILURE) ?? false;

const fieldLines = ({ rawResponse }: Judged) =>
  outputViolations(parseContract(rawResponse ?? "")).map(
    (v) => `  ${v.field}: ${v.message}`,
  );

/**
 * What to say of a unit's attempts, which hold at least one. The verdict is of
 * the last answer the reviewer gave; a run without one says nothing of the
 * contract.
 */
export function reportAttempts(
  reviewerId: string,
  attempts: Judged[],
): { code: number; lines: string[] } {
  const answered = attempts.filter((a) => a.error === null || isInvalid(a));
  const last = answered.at(-1);
  if (!last)
    return {
      code: 1,
      lines: [
        `${reviewerId}: the contract was not checked, the review did not run to an answer: ${attempts.at(-1)?.error}`,
      ],
    };
  if (isInvalid(last))
    return {
      code: 1,
      lines: [
        `${reviewerId}: does not meet the review contract`,
        ...fieldLines(last),
      ],
    };
  const earlier = answered.find(isInvalid);
  return {
    code: 0,
    lines: [
      `${reviewerId}: meets the review contract`,
      ...(earlier
        ? [
            "  only on the second attempt; the first answer had:",
            ...fieldLines(earlier),
          ]
        : []),
    ],
  };
}

/** The matrix of one reviewer and one model, or undefined on a wrong use. */
function parseOptions(args: string[]) {
  const option = { type: "string" } as const;
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { models: option, "max-budget-usd": option },
    });
    const [reviewerId, ...extra] = positionals;
    if (reviewerId === undefined || extra.length > 0) return undefined;
    const options = parseMatrixOptions([
      "fixture",
      "--reps",
      "1",
      `--reviewers=${reviewerId}`,
      ...Object.entries(values).map(([name, value]) => `--${name}=${value}`),
    ]);
    if (options?.models.length !== 1 || options.reviewerIds?.length !== 1)
      return undefined;
    return { reviewerId, options };
  } catch {
    return undefined;
  }
}

export async function checkReviewerCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { out = console.log, err = console.error } = deps;
  const parsed = parseOptions(args);
  if (!parsed) {
    err(USAGE);
    return 2;
  }
  const { reviewerId, options } = parsed;
  const notChecked = `${reviewerId}: the contract was not checked`;
  try {
    // The run's own progress lines name a folder that is deleted.
    const record = await runFixtureUnit(
      options,
      { ...deps, out: () => {} },
      { discardResults: true },
    );
    if (!record) {
      err(notChecked);
      return 1;
    }
    // The record is redacted, so nothing printed from it holds the credential.
    const { code, lines } = reportAttempts(reviewerId, record.attempts);
    for (const line of lines) out(line);
    return code;
  } catch (error) {
    // runMatrix and the loaders keep the credential out of their messages.
    err((error as Error).message);
    err(notChecked);
    return 1;
  }
}

if (import.meta.main)
  process.exit(await checkReviewerCommand(process.argv.slice(2)));
