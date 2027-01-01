/**
 * The judge's decisions, so that scoring again asks nothing twice. A decision is
 * keyed by the judge (version, model, prompt) and by everything it was shown,
 * which holds the finding, the label and the diff. A cache on disk holds
 * private results, so only a folder git does not track is accepted.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { JudgeAnswer, JudgeIdentity } from "./judge.ts";
import { trackedContentProblem, trackedPathProblem } from "./untracked-path.ts";

export interface JudgeCache {
  get: (key: string) => JudgeAnswer | null;
  set: (key: string, answer: JudgeAnswer) => void;
}

export function judgeKey(identity: JudgeIdentity, prompt: string): string {
  const { version, model, promptHash } = identity;
  return createHash("sha256")
    .update(JSON.stringify([version, model, promptHash, prompt]))
    .digest("hex");
}

export function memoryCache(): JudgeCache {
  const entries = new Map<string, JudgeAnswer>();
  return {
    get: (key) => entries.get(key) ?? null,
    set: (key, answer) => {
      entries.set(key, answer);
    },
  };
}

/** One file per decision. Throws when git would track one. */
export async function fileCache(dir: string): Promise<JudgeCache> {
  const root = resolve(dir);
  const problem =
    (await trackedPathProblem(root)) ?? (await trackedContentProblem(root));
  if (problem) throw new Error(problem);
  const path = (key: string) => join(root, `${key}.json`);
  return {
    get(key) {
      try {
        const answer = JSON.parse(readFileSync(path(key), "utf8"));
        // Anything but a decision is asked again.
        return answer?.decision === "yes" || answer?.decision === "no"
          ? (answer as JudgeAnswer)
          : null;
      } catch {
        return null;
      }
    },
    set(key, answer) {
      mkdirSync(root, { recursive: true });
      const draft = join(root, `.${randomUUID()}.tmp`);
      writeFileSync(draft, `${JSON.stringify(answer)}\n`, { flag: "wx" });
      renameSync(draft, path(key));
    },
  };
}
