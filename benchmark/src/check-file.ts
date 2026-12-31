/**
 * The check file: a sample of the judge's decisions for a person to mark agree
 * or disagree, and the agreement rate of what was marked. The file holds private
 * results, so it is written only where git does not track it, and never over an
 * earlier one.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { JudgeIdentity } from "./judge.ts";
import type { Decision } from "./judge-findings.ts";
import { trackedPathProblem } from "./untracked-path.ts";

export const SAMPLE_SIZE = 20;

export interface CheckFile {
  judge: JudgeIdentity;
  instructions: string;
  decisions: (Decision & { verdict: "agree" | "disagree" | null })[];
}

const INSTRUCTIONS =
  'For each decision, set "verdict" to "agree" or "disagree" with its "decision"; leave null if not checked.';

/**
 * Writes up to `size` decisions, picked by their hash keys: an even spread that
 * is the same each time. False when there is a file already, which is kept.
 */
export async function writeCheckFile(
  path: string,
  judge: JudgeIdentity,
  decisions: Decision[],
  size = SAMPLE_SIZE,
): Promise<boolean> {
  const target = resolve(path);
  const problem = await trackedPathProblem(dirname(target));
  if (problem) throw new Error(problem);
  const sample = [...decisions]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .slice(0, size)
    .map((d) => ({ ...d, verdict: null }));
  const file: CheckFile = {
    judge,
    instructions: INSTRUCTIONS,
    decisions: sample,
  };
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  return true;
}

/** Null when there is no file. Throws on one that cannot be read as written. */
export function readCheckFile(path: string): CheckFile | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let file: CheckFile;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error(`${path}: is not JSON`);
  }
  if (!Array.isArray(file?.decisions))
    throw new Error(`${path}: has no list of decisions`);
  for (const [i, { verdict }] of file.decisions.entries())
    if (![null, "agree", "disagree"].includes(verdict))
      throw new Error(
        `${path}: decisions[${i}].verdict must be agree or disagree, or null`,
      );
  return file;
}

export type Agreement =
  | { checked: false }
  | { checked: true; agreed: number; sample: number; rate: number };

/**
 * Over the marked decisions that are still among these scores' decisions: a
 * verdict on an answer the scores do not hold says nothing about them.
 */
export function agreement(
  file: CheckFile | null,
  decisions: Decision[],
): Agreement {
  const current = new Map(decisions.map((d) => [d.key, d.decision]));
  const marked = (file?.decisions ?? []).filter(
    (d) => d.verdict !== null && current.get(d.key) === d.decision,
  );
  if (marked.length === 0) return { checked: false };
  const agreed = marked.filter((d) => d.verdict === "agree").length;
  return {
    checked: true,
    agreed,
    sample: marked.length,
    rate: agreed / marked.length,
  };
}
