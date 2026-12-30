/**
 * The one way to read a set from disk. It refuses a set with any violation, so
 * every command that loads through it refuses the same sets.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import setSchema from "../schemas/set.schema.json" with { type: "json" };
import {
  type Case,
  checkSet,
  type SetEntry,
  type SetInfo,
  type Violation,
} from "./format.ts";

/** The committed sets: the made-up fixture and nothing else. */
export const SETS_DIR = join(import.meta.dir, "../sets");
/** Where imports are written. Imported sets are private: this is git-ignored. */
export const LOCAL_SETS_DIR = join(import.meta.dir, "../local/sets");
const SET_ID = new RegExp(setSchema.properties.id.pattern);

export type LoadedSet =
  | { ok: true; set: SetInfo; cases: Case[] }
  | { ok: false; violations: Violation[] };

const refuse = (file: string, message: string): LoadedSet => ({
  ok: false,
  violations: [{ file, field: "(root)", message }],
});

export function loadSet(setId: string, setsDir = SETS_DIR): LoadedSet {
  // The id becomes a directory name, so it must not be able to leave setsDir.
  if (!SET_ID.test(setId))
    return refuse("set id", "must be lowercase letters, digits and hyphens");
  const dir = join(setsDir, setId);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    return refuse(setId, "no such set");

  const entries: SetEntry[] = readdirSync(dir).map((name) => {
    const path = join(dir, name);
    return {
      name,
      bytes: lstatSync(path).isFile() ? readFileSync(path) : null,
    };
  });
  const { violations, set, cases } = checkSet(setId, entries);
  if (violations.length > 0 || !set) return { ok: false, violations };
  return { ok: true, set, cases };
}
