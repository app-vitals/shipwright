/**
 * The one way to write a set to disk. The files are checked in memory first, so
 * a set that would not load is never written.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Case, checkSet, SET_FILE, type SetInfo } from "./format.ts";
import { contentHash } from "./hash.ts";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** `dir` is the set's own directory, named after its id. */
export function writeSet(
  dir: string,
  info: Omit<SetInfo, "contentHash">,
  cases: Case[],
): void {
  const encode = (value: unknown) => new TextEncoder().encode(json(value));
  const files = cases.map((c) => ({ name: `${c.id}.json`, bytes: encode(c) }));
  const set: SetInfo = { ...info, contentHash: contentHash(files) };
  const entries = [...files, { name: SET_FILE, bytes: encode(set) }];
  const { violations } = checkSet(info.id, entries);
  if (violations.length > 0)
    throw new Error(
      violations.map((v) => `${v.file}: ${v.field}: ${v.message}`).join("\n"),
    );
  mkdirSync(dir, { recursive: true });
  for (const { name, bytes } of entries) writeFileSync(join(dir, name), bytes);
}
