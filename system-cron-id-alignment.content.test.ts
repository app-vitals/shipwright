/**
 * system-cron-id-alignment.content.test.ts
 *
 * Guards skill/command docs against drifting from the registered system crons.
 * Every `--cron ID ... (default `<id>`)` default and every hard-coded
 * `"originRef": "<id>"` literal must name an id in DEFAULT_SYSTEM_CRONS (or be
 * on the small allowlist below). A new cron added to DEFAULT_SYSTEM_CRONS needs
 * no change here.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DEFAULT_SYSTEM_CRONS } from "./task-store/src/system-cron-service";

const ROOT = import.meta.dir;

/** Ids that are legitimately not registered system crons. */
const ALLOWLIST: ReadonlySet<string> = new Set([
  // /test-fix standalone runs create skill-origin tasks (originKind "skill").
  "test-fix",
  // Documentation placeholders, substituted at runtime.
  "<CRON_ID>",
  "<origin-cron id>",
]);

const CRON_DEFAULT_RE = /--cron ID[^\n]*?\(default `([^`]+)`\)/g;
const ORIGIN_REF_RE = /"originRef":\s*"([^"]+)"/g;

export interface IdRef {
  file: string;
  id: string;
}

export function extractCronIds(file: string, content: string): IdRef[] {
  const refs: IdRef[] = [];
  for (const re of [CRON_DEFAULT_RE, ORIGIN_REF_RE]) {
    for (const m of content.matchAll(re)) refs.push({ file, id: m[1] });
  }
  return refs;
}

export function findUnregistered(
  refs: IdRef[],
  registered: ReadonlySet<string>,
): string[] {
  return refs
    .filter((r) => !registered.has(r.id) && !ALLOWLIST.has(r.id))
    .map(
      (r) =>
        `${r.file}: cron id '${r.id}' is not registered in DEFAULT_SYSTEM_CRONS`,
    );
}

function docFiles(): string[] {
  const skillsDir = join(ROOT, "plugins/shipwright/skills");
  const cmdDir = join(ROOT, "plugins/shipwright/commands");
  const files: string[] = [];
  for (const d of readdirSync(skillsDir, { withFileTypes: true })) {
    const p = join(skillsDir, d.name, "SKILL.md");
    if (d.isDirectory() && existsSync(p)) files.push(p);
  }
  for (const f of readdirSync(cmdDir)) {
    if (f.endsWith(".md")) files.push(join(cmdDir, f));
  }
  return files;
}

const registered = new Set(DEFAULT_SYSTEM_CRONS.map((c) => c.id));

describe("system cron id alignment", () => {
  const refs = docFiles().flatMap((f) =>
    extractCronIds(relative(ROOT, f), readFileSync(f, "utf8")),
  );

  it("finds both the --cron default and originRef patterns", () => {
    expect(refs.length).toBeGreaterThan(0);
    const all = docFiles().map((f) => readFileSync(f, "utf8"));
    const hasDefault = all.some((c) => new RegExp(CRON_DEFAULT_RE).test(c));
    const hasOrigin = all.some((c) => new RegExp(ORIGIN_REF_RE).test(c));
    expect(hasDefault).toBe(true);
    expect(hasOrigin).toBe(true);
  });

  it("every referenced cron id is registered or allowlisted", () => {
    expect(findUnregistered(refs, registered)).toEqual([]);
  });

  it("fixture: an unregistered id fails, naming file and id", () => {
    const fixture = [
      "- `--cron ID` — system-cron id (default `ghost-patrol`)",
      '  "originRef": "phantom-cron",',
      '  "originRef": "<CRON_ID>",',
    ].join("\n");
    const failures = findUnregistered(
      extractCronIds("fixtures/SKILL.md", fixture),
      registered,
    );
    expect(failures).toEqual([
      "fixtures/SKILL.md: cron id 'ghost-patrol' is not registered in DEFAULT_SYSTEM_CRONS",
      "fixtures/SKILL.md: cron id 'phantom-cron' is not registered in DEFAULT_SYSTEM_CRONS",
    ]);
  });
});
