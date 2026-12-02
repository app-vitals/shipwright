/**
 * RDY-1.1 content tests: docs/readiness.md must list exactly the catalogue's
 * checks, levels and owners, and no file added by the agent-readiness session
 * may name a competitor.
 *
 * Lives at the repo root because `bun test` never walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CRON_JOINS_AT,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_LEVELS,
} from "./plugins/shipwright/scripts/readiness-catalogue.ts";

const ROOT = resolve(import.meta.dir);
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const CHECK_ROW =
  /^\|\s*(\d)\s*\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|\s*([a-z-]+)\s*\|$/;
const JOINS_ROW = /^\|\s*([a-z-]+)\s*\|\s*(\d)\s*\|$/;

interface DocCheck {
  level: number;
  id: string;
  title: string;
  owner: string;
}

const parseChecks = (md: string): DocCheck[] =>
  md
    .split("\n")
    .map((l) => CHECK_ROW.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ level: Number(m[1]), id: m[2], title: m[3], owner: m[4] }));

const parseJoinsAt = (md: string): Record<string, number> =>
  Object.fromEntries(
    md
      .split("\n")
      .map((l) => JOINS_ROW.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1], Number(m[2])]),
  );

/** Describes every difference between the doc and the catalogue (empty = in sync). */
const diffDoc = (md: string): string[] => {
  const problems: string[] = [];
  const docChecks = parseChecks(md);
  const docById = new Map(docChecks.map((c) => [c.id, c]));
  for (const c of READINESS_CATALOGUE) {
    const d = docById.get(c.id);
    if (!d) problems.push(`doc is missing check ${c.id}`);
    else {
      if (d.level !== c.level)
        problems.push(`${c.id}: level ${d.level} != ${c.level}`);
      if (d.owner !== c.owner)
        problems.push(`${c.id}: cron ${d.owner} != ${c.owner}`);
      if (d.title !== c.title) problems.push(`${c.id}: title differs`);
    }
  }
  const catIds = new Set(READINESS_CATALOGUE.map((c) => c.id));
  for (const d of docChecks)
    if (!catIds.has(d.id)) problems.push(`doc has extra check ${d.id}`);
  if (docChecks.length !== new Set(docChecks.map((c) => c.id)).size) {
    problems.push("doc lists a check more than once");
  }
  const docJoins = parseJoinsAt(md);
  for (const [cron, at] of Object.entries(CRON_JOINS_AT)) {
    if (docJoins[cron] !== at)
      problems.push(`${cron}: joins-at ${docJoins[cron]} != ${at}`);
  }
  for (const cron of Object.keys(docJoins)) {
    if (!(cron in CRON_JOINS_AT)) problems.push(`doc has extra cron ${cron}`);
  }
  return problems;
};

describe("docs/readiness.md sync", () => {
  const md = read("docs/readiness.md");

  it("lists exactly the catalogue's checks, levels, titles and crons, in order", () => {
    expect(parseChecks(md)).toEqual(READINESS_CATALOGUE.map((c) => ({ ...c })));
  });

  it("lists every cron's joins-at level", () => {
    expect(parseJoinsAt(md)).toEqual({ ...CRON_JOINS_AT });
  });

  it("differs from the catalogue in no check, level, cron or joins-at value", () => {
    expect(diffDoc(md)).toEqual([]);
  });

  it("the comparator detects a changed level, cron, title, joins-at, missing or extra row", () => {
    const first = READINESS_CATALOGUE[0];
    if (!first) throw new Error("empty catalogue");
    const row = `| ${first.level} | \`${first.id}\` | ${first.title} | ${first.owner} |`;
    expect(md).toContain(row);
    const mutants = [
      md.replace(
        row,
        `| 2 | \`${first.id}\` | ${first.title} | ${first.owner} |`,
      ),
      md.replace(
        row,
        `| ${first.level} | \`${first.id}\` | ${first.title} | environments |`,
      ),
      md.replace(
        row,
        `| ${first.level} | \`${first.id}\` | ${first.title} changed | ${first.owner} |`,
      ),
      md.replace(`${row}\n`, ""),
      md.replace(
        row,
        `${row}\n| 1 | \`extra-check\` | Extra | entropy-patrol |`,
      ),
      md.replace("| error-patrol | 3 |", "| error-patrol | 4 |"),
    ];
    for (const m of mutants) {
      expect(m).not.toBe(md);
      expect(diffDoc(m).length).toBeGreaterThan(0);
    }
  });

  it("mentions the ladder, the five level questions and catalogue version 2", () => {
    expect(md).toContain("ladder");
    expect(md).toContain(`catalogue version ${READINESS_CATALOGUE_VERSION}`);
    for (const q of Object.values(READINESS_LEVELS)) expect(md).toContain(q);
    expect(md).not.toContain("operator");
  });

  it("is listed in the CLAUDE.md Reference section", () => {
    expect(read("CLAUDE.md")).toContain("**docs/readiness.md**");
  });
});

// Assembled via concatenation so this file does not itself contain a name.
const BANNED = [
  "fact" + "ory\\.ai",
  "de" + "vin\\.ai",
  "cogni" + "tion\\.ai",
  "wind" + "surf",
  "code" + "ium",
  "tab" + "nine",
  "source" + "graph",
  "repl" + "it agent",
].map((p) => new RegExp(p, "i"));

// Files added by the agent-readiness session. Extend as later RDY tasks land.
const SESSION_PATHS = [
  "planning/agent-readiness",
  "docs/readiness.md",
  "readiness.content.test.ts",
  "plugins/shipwright/scripts/readiness-catalogue.ts",
  "plugins/shipwright/scripts/readiness-catalogue.unit.test.ts",
  "plugins/shipwright/scripts/readiness-owners.unit.test.ts",
];

const walk = (rel: string): string[] =>
  statSync(join(ROOT, rel)).isDirectory()
    ? readdirSync(join(ROOT, rel)).flatMap((e) => walk(join(rel, e)))
    : [rel];

describe("no competitor names in agent-readiness files", () => {
  const files = SESSION_PATHS.flatMap(walk);

  it("scans the session's files", () => {
    expect(files.length).toBeGreaterThanOrEqual(SESSION_PATHS.length);
  });

  it("finds no banned word", () => {
    const hits = files.flatMap((f) =>
      read(f)
        .split("\n")
        .flatMap((line, i) =>
          BANNED.filter((re) => re.test(line)).map(() => `${f}:${i + 1}`),
        ),
    );
    expect(hits).toEqual([]);
  });
});
