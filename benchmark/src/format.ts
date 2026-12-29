/**
 * The case and set file format: the JSON Schemas in ../schemas, plus the rules a
 * schema cannot state. No I/O. Violations name the file and field, never a value.
 */
import {
  assertSupportedSchema,
  type Schema,
  validateText,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import caseSchema from "../schemas/case.schema.json" with { type: "json" };
import setSchema from "../schemas/set.schema.json" with { type: "json" };
import { contentHash } from "./hash.ts";

export interface Revision {
  commit: string;
  pathsFrom?: { commit: string; paths: string[] };
  patch?: {
    repo: string;
    commit: string;
    path: string;
    direction: "forward" | "reverse";
  };
}

export interface Label {
  file: string;
  lines: { start: number; end: number };
  description: string;
  category: string;
  areas: string[];
  evidence: { fixCommit: string; issue?: string };
}

export interface Case {
  id: string;
  repo: string;
  head: Revision;
  base: Revision;
  kind: "defect" | "clean";
  split?: "open" | "holdout";
  headDate: string;
  title: string;
  description: string;
  origin: { set: string; bugId: string };
  provenance: { derivation: string; toolVersion: string };
  labels?: Label[];
  cleanReason?: string;
}

export interface SetInfo {
  id: string;
  version: string;
  description: string;
  purpose: "proof-of-concept" | "evidence";
  titles: "generated";
  sources: {
    name: string;
    license: string;
    url?: string;
    citation?: string;
  }[];
  contentHash: string;
}

export interface Violation {
  file: string;
  field: string;
  message: string;
}

/** One entry of a set directory. `bytes` is null unless it is a regular file. */
export interface SetEntry {
  name: string;
  bytes: Uint8Array | null;
}

export const SET_FILE = "set.json";

assertSupportedSchema(caseSchema, "case.schema.json");
assertSupportedSchema(setSchema, "set.schema.json");

/** The `generated` form of a title: the changed paths and nothing else. */
export function generatedTitle(paths: string[]): string {
  const [first, ...rest] = [...paths].sort();
  if (rest.length === 0) return `Change ${first}`;
  const files = rest.length === 1 ? "file" : "files";
  return `Change ${first} and ${rest.length} more ${files}`;
}

const GENERATED_TITLE =
  /^Change \S+( and (1 more file|([2-9]|[1-9]\d+) more files))?$/;

/** Where one sentence of a label description ends and the next begins. */
export const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z])/;

type Loose = Record<string, unknown>;
const asObject = (v: unknown): Loose =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Loose) : {};

/** Case rules beyond the schema. `value` may have any shape. */
function caseRules(value: unknown, stem: string): [string, string][] {
  const c = asObject(value);
  const out: [string, string][] = [];
  const fail = (field: string, message: string) => out.push([field, message]);
  const labels = Array.isArray(c.labels) ? c.labels : [];

  if (typeof c.id === "string") {
    if (c.id !== stem) fail("id", "must match the file name");
    if (
      (c.kind === "defect" || c.kind === "clean") &&
      c.id.toLowerCase().includes(c.kind)
    )
      fail("id", "must not contain the case's kind");
  }
  if (c.kind === "clean" && labels.length > 0)
    fail("labels", "a clean case must have no labels");
  if (c.kind === "defect" && c.cleanReason !== undefined)
    fail("cleanReason", "is only for clean cases");

  // Every set is `generated`, the one value set.json accepts.
  if (typeof c.title === "string" && !GENERATED_TITLE.test(c.title))
    fail("title", "is not in the generated form");
  if (typeof c.description === "string" && c.description !== "")
    fail("description", "must be empty in a generated set");

  for (const side of ["head", "base"]) {
    const rev = asObject(c[side]);
    if (rev.patch !== undefined && rev.pathsFrom !== undefined)
      fail(side, "takes a patch or pathsFrom, not both");
  }
  if (c.head !== undefined && Bun.deepEquals(c.head, c.base))
    fail("head", "must differ from base");

  labels.forEach((item, i) => {
    const label = asObject(item);
    const { start, end } = asObject(label.lines);
    if (typeof start === "number" && typeof end === "number" && end < start)
      fail(`labels[${i}].lines.end`, "must not be before start");
    if (
      typeof label.description === "string" &&
      label.description.split(SENTENCE_BREAK).length > 3
    )
      fail(`labels[${i}].description`, "must be at most three sentences");
  });
  return out;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every violation in a set directory's entries, and the files it parsed. */
export function checkSet(
  setId: string,
  entries: SetEntry[],
): { violations: Violation[]; set: SetInfo | undefined; cases: Case[] } {
  const violations: Violation[] = [];
  const fail = (name: string, field: string, message: string) =>
    violations.push({
      file: name ? `${setId}/${name}` : setId,
      field,
      message,
    });
  const decoder = new TextDecoder();
  const read = (name: string, bytes: Uint8Array, schema: Schema) => {
    const text = decoder.decode(bytes);
    for (const e of validateText(name, text, schema))
      fail(name, e.field, e.message);
    return parse(text);
  };

  let set: unknown;
  let hasSet = false;
  const caseFiles: { name: string; bytes: Uint8Array }[] = [];
  const cases: Case[] = [];
  for (const { name, bytes } of [...entries].sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    if (bytes === null || !name.endsWith(".json")) {
      fail(name, "(root)", "unexpected entry in the set directory");
    } else if (name === SET_FILE) {
      hasSet = true;
      set = read(name, bytes, setSchema as Schema);
    } else {
      caseFiles.push({ name, bytes });
      const value = read(name, bytes, caseSchema as Schema);
      for (const [field, message] of caseRules(value, name.slice(0, -5)))
        fail(name, field, message);
      if (value !== undefined) cases.push(value as Case);
    }
  }

  if (caseFiles.length === 0) fail("", "(root)", "the set has no case files");
  if (!hasSet) fail(SET_FILE, "(root)", "is missing");
  const { id, contentHash: recorded } = asObject(set);
  if (typeof id === "string" && id !== setId)
    fail(SET_FILE, "id", "must match the set directory name");
  const computed = contentHash(caseFiles);
  // A public checksum of public files, so a plain comparison is enough.
  if (typeof recorded === "string" && recorded !== computed)
    fail(
      SET_FILE,
      "contentHash",
      `does not match the case files (computed ${computed})`,
    );

  return { violations, set: set as SetInfo | undefined, cases };
}
