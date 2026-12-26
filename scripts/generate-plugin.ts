/**
 * scripts/generate-plugin.ts
 * Render the provider-neutral plugin sources under `plugin-src/` into the
 * checked-in `plugins/shipwright/` tree, or verify that tree is current.
 *
 *   bun run generate:plugin          write generated files
 *   bun run check:plugin             fail if any generated file is stale or orphaned
 *   generate-plugin.ts baseline      rewrite the Codex forbidden-string baseline
 *
 * The mappings live in `plugin-src/plugin-gen.json`. Besides the markdown the
 * library renders, `generate` writes each Codex skill's `agents/openai.yaml`
 * (see `codex-metadata.ts`) and copies non-markdown sources to both trees
 * (see `expectedAssets`), and `check` compares those files too, runs the
 * Codex forbidden-string check over the copied assets and flags codex assets
 * with no source (see `assetProblems`).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  check,
  generate,
  getTarget,
  PluginGenError,
} from "@app-vitals/agent-lib/plugin-gen";
import { existingMetadata, expectedMetadata } from "./codex-metadata.ts";

export const GENERATE_COMMAND = "bun run generate:plugin";

/** Ratchet baseline of known Codex forbidden-string violations, repo-relative. */
export const CODEX_BASELINE = "plugin-src/codex-forbidden-baseline.json";

const PLUGIN_DIR = "plugins/shipwright";
const CODEX_OUT = `${PLUGIN_DIR}/codex`;
/** Output trees owned by a mapping; markdown elsewhere under PLUGIN_DIR is hand-maintained. */
const GENERATED_PREFIXES = [
  `${PLUGIN_DIR}/agents/`,
  `${PLUGIN_DIR}/references/`,
  `${PLUGIN_DIR}/skills/`,
  `${CODEX_OUT}/`,
];

const root = join(import.meta.dir, "..");

/**
 * The library's codex target ships with no baseline, and re-registering a
 * target throws, so attach the ratchet baseline to the registered target. The
 * baseline can only shrink and is now empty, so the check is hard.
 */
function configureCodexBaseline(enabled: boolean): void {
  const target = getTarget("codex");
  if (!target.forbidden) return;
  target.forbidden = enabled
    ? { ...target.forbidden, baseline: CODEX_BASELINE }
    : { strings: [] };
}

/**
 * The codex mapping writes into `plugins/shipwright`, so the library sees the
 * hand-maintained markdown there (README.md, CLAUDE.md, ...) as orphans. Those
 * are not generated output; only the mapped trees are.
 */
export function isHandMaintained(path: string): boolean {
  return !GENERATED_PREFIXES.some((p) => path.startsWith(p));
}

function listHandMaintained(): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = posix.join(rel, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(child);
      } else if (e.name.endsWith(".md") && isHandMaintained(child)) {
        out.push(child);
      }
    }
  };
  walk(PLUGIN_DIR);
  return out;
}

const SRC_DIR = "plugin-src/shipwright";
/** Source trees whose non-markdown files are copied to both targets. */
const ASSET_TREES = ["references", "skills"];

/**
 * Claude-only wording in a non-markdown source, rewritten for the Codex copy.
 * The library's fragments only apply to markdown, so assets need their own
 * per-target rendering; the forbidden-string check in `assetProblems` catches
 * anything this list misses.
 */
const CODEX_ASSET_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ["CLAUDE.md or AGENTS.md", "AGENTS.md"],
];

/** Renders an asset's source for the Codex tree. */
export function renderCodexAsset(content: string): string {
  let out = content;
  for (const [from, to] of CODEX_ASSET_REWRITES) out = out.split(from).join(to);
  return out;
}

/**
 * The plugin generator only renders markdown, so non-markdown sources under
 * `plugin-src/shipwright/{references,skills}` (e.g. `references/principles.yml`)
 * are copied verbatim to the claude tree (`plugins/shipwright/<rel>`) and,
 * through `renderCodexAsset`, to the codex tree (`plugins/shipwright/codex/<rel>`).
 * Maps output path to content.
 */
export function expectedAssets(base: string = root): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    const full = join(base, SRC_DIR, rel);
    if (!existsSync(full)) return;
    for (const e of readdirSync(full, { withFileTypes: true })) {
      const child = posix.join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else if (!e.name.endsWith(".md")) {
        const content = readFileSync(join(base, SRC_DIR, child), "utf8");
        out.set(`${PLUGIN_DIR}/${child}`, content);
        out.set(`${CODEX_OUT}/${child}`, renderCodexAsset(content));
      }
    }
  };
  for (const tree of ASSET_TREES) walk(tree);
  return out;
}

/**
 * Non-markdown files in the codex tree that are neither a skill's
 * `agents/openai.yaml` nor an expected asset. The claude tree is not scanned:
 * it also holds hand-maintained tests, scripts and JSON next to the assets.
 */
export function orphanAssets(
  base: string = root,
  expected: ReadonlyMap<string, string> = expectedAssets(base),
): string[] {
  const out: string[] = [];
  const metadata = new Set(existingMetadata(base));
  const walk = (rel: string): void => {
    const full = join(base, rel);
    if (!existsSync(full)) return;
    for (const e of readdirSync(full, { withFileTypes: true })) {
      const child = posix.join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else if (
        !e.name.endsWith(".md") &&
        !metadata.has(child) &&
        !expected.has(child)
      ) {
        out.push(child);
      }
    }
  };
  for (const tree of ASSET_TREES) walk(`${CODEX_OUT}/${tree}`);
  return out.sort();
}

/**
 * Forbidden-string and orphan problems for the codex assets. The library's
 * forbidden check only scans the markdown it renders, so copied assets are
 * checked here; the baseline does not apply, so any hit is a failure.
 */
export function assetProblems(
  strings: readonly string[],
  base: string = root,
): string[] {
  const expected = expectedAssets(base);
  const messages: string[] = [];
  for (const [path, content] of expected) {
    if (!path.startsWith(`${CODEX_OUT}/`)) continue;
    for (const string of strings) {
      if (content.includes(string)) {
        messages.push(
          `${path} contains Codex-forbidden string "${string}"; add a rewrite to CODEX_ASSET_REWRITES in scripts/generate-plugin.ts or reword the source.`,
        );
      }
    }
  }
  for (const path of orphanAssets(base, expected)) {
    messages.push(
      `${path} has no source under ${SRC_DIR}; run \`${GENERATE_COMMAND}\`.`,
    );
  }
  return messages;
}

function generateAll(): void {
  const keep = new Map(
    listHandMaintained().map((p) => [p, readFileSync(join(root, p))]),
  );
  try {
    const result = generate({ root });
    for (const path of result.written) console.log(`wrote ${path}`);
    for (const path of result.removed) {
      if (!keep.has(path)) console.log(`removed ${path}`);
    }
    for (const warning of result.warnings ?? []) console.warn(warning);
  } finally {
    // The library deletes markdown it did not generate; put hand-maintained files back.
    for (const [p, data] of keep) {
      if (!existsSync(join(root, p))) {
        mkdirSync(dirname(join(root, p)), { recursive: true });
        writeFileSync(join(root, p), data);
      }
    }
  }
  const expected = expectedMetadata(root);
  for (const [path, content] of [...expected, ...expectedAssets()]) {
    const full = join(root, path);
    if (existsSync(full) && readFileSync(full, "utf8") === content) continue;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    console.log(`wrote ${path}`);
  }
  for (const path of existingMetadata(root)) {
    if (expected.has(path)) continue;
    rmSync(join(root, path));
    console.log(`removed ${path}`);
  }
  for (const path of orphanAssets()) {
    rmSync(join(root, path));
    console.log(`removed ${path}`);
  }
}

/** Every drift, orphan, forbidden-string and metadata problem; empty when current. */
export function checkAll(): string[] {
  configureCodexBaseline(true);
  const result = check({ root, command: GENERATE_COMMAND });
  const messages = [
    ...result.problems
      .filter((p) => !(p.kind === "orphan" && isHandMaintained(p.path)))
      .map((p) => p.message),
    ...(result.forbidden ?? []).map((p) => p.message),
  ];
  const expected = expectedMetadata(root);
  for (const [path, content] of [...expected, ...expectedAssets()]) {
    const full = join(root, path);
    if (!existsSync(full)) {
      messages.push(`${path} is missing. Run \`${GENERATE_COMMAND}\`.`);
    } else if (readFileSync(full, "utf8") !== content) {
      messages.push(
        `${path} differs from its generated output; run \`${GENERATE_COMMAND}\`.`,
      );
    }
  }
  for (const path of existingMetadata(root)) {
    if (!expected.has(path)) {
      messages.push(`${path} has no skill; run \`${GENERATE_COMMAND}\`.`);
    }
  }
  messages.push(...assetProblems(getTarget("codex").forbidden?.strings ?? []));
  return [...new Set(messages)];
}

interface Violation {
  path: string;
  string: string;
  count: number;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const child = posix.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(child));
    else if (e.name.endsWith(".md")) out.push(child);
  }
  return out.sort();
}

/** Counts forbidden strings in the generated Codex markdown, as baseline entries. */
export function collectViolations(strings: readonly string[]): Violation[] {
  const out: Violation[] = [];
  if (
    !existsSync(join(root, CODEX_OUT)) ||
    !statSync(join(root, CODEX_OUT)).isDirectory()
  ) {
    return out;
  }
  for (const path of listFiles(CODEX_OUT)) {
    const content = readFileSync(join(root, path), "utf8");
    for (const string of strings) {
      let count = 0;
      for (const line of content.split("\n")) {
        let from = 0;
        for (;;) {
          const at = line.indexOf(string, from);
          if (at === -1) break;
          count++;
          from = at + string.length;
        }
      }
      if (count > 0) out.push({ path, string, count });
    }
  }
  return out;
}

/**
 * Regenerates with the forbidden check off, then rewrites the baseline from
 * what is on disk. Use it to ratchet the baseline down after reducing
 * violations; review the diff, since it must only shrink.
 */
function rebaseline(): void {
  const strings = getTarget("codex").forbidden?.strings ?? [];
  configureCodexBaseline(false);
  generateAll();
  const violations = collectViolations(strings);
  writeFileSync(
    join(root, CODEX_BASELINE),
    `${JSON.stringify({ violations }, null, 2)}\n`,
  );
  console.log(`wrote ${CODEX_BASELINE} (${violations.length} entries)`);
}

export function main(argv: readonly string[]): number {
  const mode = argv[0] ?? "generate";
  try {
    if (mode === "baseline") {
      rebaseline();
      return 0;
    }
    configureCodexBaseline(true);
    if (mode === "generate") {
      generateAll();
      return 0;
    }
    if (mode === "check") {
      const messages = checkAll();
      for (const message of messages) console.error(message);
      if (messages.length > 0) return 1;
      console.log("generate-plugin: generated files are up to date");
      return 0;
    }
    console.error("usage: generate-plugin.ts [generate|check|baseline]");
    return 2;
  } catch (err) {
    if (!(err instanceof PluginGenError)) throw err;
    console.error(err.message);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
