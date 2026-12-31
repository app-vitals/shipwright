/**
 * Finds the shell snippets in the patch, review and merge instructions that call
 * the task-store or agent API with an id in the path. Shared by the
 * `api-id-guard` tests, which read them and run them.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const ROOTS = [
  "plugin-src/shipwright",
  "plugins/shipwright",
  "plugins/shipwright/codex",
];

export function instructionFiles(root: string): string[] {
  const inDir = (dir: string) =>
    readdirSync(join(REPO_ROOT, root, dir))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `${root}/${dir}/${f}`);
  return [
    ...["patch", "review", "merge"].map((s) => `${root}/skills/${s}/SKILL.md`),
    ...inDir("references/patch"),
    ...inDir("references/review"),
    `${root}/references/escalation-pattern.md`,
    `${root}/references/reviews-schema.md`,
    `${root}/references/methodology-contracts/patch.md`,
  ];
}

export const FILES = ROOTS.flatMap(instructionFiles);
export const read = (file: string) =>
  readFileSync(join(REPO_ROOT, file), "utf8");

/** `/prs/$X`, `/tasks/${X}`, `/agents/{x}`: an id segment in a request path. */
export const ID_IN_PATH = /\/(?:prs|tasks|agents)\/(\$\{?\w+\}?|\{[\w. -]+\})/g;

const FENCE = /^([ \t]*)```(?:bash|sh)[ \t]*\n([\s\S]*?)^\1```[ \t]*$/gm;
export const fences = (md: string) => [...md.matchAll(FENCE)].map((m) => m[2]);
export const prose = (md: string) => md.replace(FENCE, "");
export const curlSpans = (md: string) =>
  [...prose(md).matchAll(/`([^`]*\bcurl\b[^`]*)`/g)].map((m) => m[1]);
