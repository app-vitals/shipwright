/**
 * What a run is, kept in its folder as `manifest.json`. A run is resumed only
 * with the same set, matrix and reviewer definitions, so that the records of one
 * run folder are never of different tests.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Manifest {
  runId: string;
  set: { id: string; hash: string };
  cases: string[];
  reviewers: { id: string; type: string; promptVersion: string }[];
  models: string[];
  repetitions: number;
}

const FILE = "manifest.json";

/** Makes the run's folder, which must be new. */
export function createRun(runDir: string, manifest: Manifest): void {
  mkdirSync(dirname(runDir), { recursive: true });
  mkdirSync(runDir);
  const draft = join(runDir, `.${FILE}.tmp`);
  writeFileSync(draft, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(draft, join(runDir, FILE));
}

/** The order of a list does not change what a run tests. */
const canonical = (value: unknown): string =>
  JSON.stringify(
    Array.isArray(value)
      ? value.map((item) => JSON.stringify(item)).sort()
      : value,
  );

/** Null when the folder holds no readable run. */
export function readManifest(runDir: string): Manifest | null {
  try {
    return JSON.parse(readFileSync(join(runDir, FILE), "utf8"));
  } catch {
    return null;
  }
}

/** Throws unless the folder holds a run of exactly this. */
export function checkResume(runDir: string, wanted: Manifest): void {
  const found = readManifest(runDir);
  if (!found)
    throw new Error(`there is no run ${wanted.runId} to resume at ${runDir}`);
  const differing = (Object.keys(wanted) as (keyof Manifest)[]).filter(
    (key) => canonical(found[key]) !== canonical(wanted[key]),
  );
  if (differing.length > 0)
    throw new Error(
      `run ${wanted.runId} cannot be resumed: it differs in: ${differing.join(", ")}`,
    );
}
