/**
 * One unit's record and where it is kept: `<results>/<run id>/`, one file per
 * unit. A record appears whole or not at all, and is never written twice.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LaunchResponse } from "./launch-response.ts";

/** What makes a unit one unit of one run. */
export interface UnitKey {
  runId: string;
  caseId: string;
  reviewerId: string;
  /** The model as named to the client. */
  model: string;
  /** From 1. */
  repetition: number;
}

export type Usage = LaunchResponse["usage"];

/** One headless run. */
export interface Attempt {
  /** `ok` when the answer is valid review contract output. */
  status: "ok" | "failed";
  /** The reviewer's final text; null when the run gave none. */
  rawResponse: string | null;
  reportedModel: string | null;
  /** Null when the run ended before it reported its spend. */
  usage: Usage | null;
  /** The client's estimate, not a bill. Null as for `usage`. */
  costUsd: number | null;
  /** Of the headless run alone, without preparing the checkout. */
  wallTimeMs: number;
  error: string | null;
}

/**
 * The unit's status, raw response and error are its last attempt's; its reported
 * model is that of the last attempt that reported one. Its tokens,
 * cost and wall time are the sum over all attempts: what the unit really took.
 */
export interface UnitRecord extends UnitKey, Attempt {
  setId: string;
  setHash: string;
  /** Content hash of the reviewer's definition as loaded for this unit. */
  promptVersion: string;
  /** The operator's own name for that version. */
  promptLabel?: string;
  /**
   * False when an attempt ended before it reported its spend: `usage` and
   * `costUsd` then hold what the other attempt reported, a lower bound, or null.
   */
  spendComplete: boolean;
  versions: { harness: string; plugin: string | null; client: string };
  attempts: Attempt[];
}

export class RecordExistsError extends Error {
  override name = "RecordExistsError";
}

/** No `_`, which joins the parts, and no way to leave the folder. */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9.[\]-]{0,99}$/;

export function recordPath(resultsDir: string, key: UnitKey): string {
  for (const part of ["runId", "caseId", "reviewerId", "model"] as const)
    if (!NAME.test(key[part]))
      throw new Error(`${part} cannot be part of a file name`);
  if (!Number.isInteger(key.repetition) || key.repetition < 1)
    throw new Error("repetition must be a whole number from 1");
  const { runId, caseId, reviewerId, model, repetition } = key;
  const name = [caseId, reviewerId, model, repetition].join("_");
  return join(resultsDir, runId, `${name}.json`);
}

/** Returns the record's path. Throws RecordExistsError if there is one. */
export function writeRecord(resultsDir: string, record: UnitRecord): string {
  const path = recordPath(resultsDir, record);
  mkdirSync(dirname(path), { recursive: true });
  const draft = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    const file = openSync(draft, "wx");
    try {
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    // Unlike a rename, a link fails when the name is taken.
    linkSync(draft, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new RecordExistsError(`there is already a record at ${path}`);
    throw error;
  } finally {
    rmSync(draft, { force: true });
  }
  return path;
}
