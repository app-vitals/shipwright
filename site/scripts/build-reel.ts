#!/usr/bin/env bun
/**
 * site/scripts/build-reel.ts
 *
 * Builds one narrated reel for the docs site:
 *   site/reels/<name>.sizzle.json  ->  site/public/reels/<name>.sizzle.html
 *
 * The deck is rendered by the `sizzle` plugin's build_deck.py, then its
 * default palette is replaced with Shipwright Harness brand tokens so the
 * reel matches the site and passes brand-lint. See site/reels/README.md.
 *
 *   cd site && SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts <name> [--final]
 */

import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import tokens from "../brand/tokens.json";

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ROOT_BLOCK_RE = /:root\s*\{[^}]*\}/;

/** "#RRGGBB" -> "rgba(r,g,b,alpha)": a tint that carries no new hex colour. */
export function tint(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`tint: not a 6-digit hex colour: ${hex}`);
  const [r, g, b] = m.slice(1).map((part) => Number.parseInt(part, 16));
  return `rgba(${r},${g},${b},${alpha})`;
}

/** The deck's `:root` variables, every colour taken from brand tokens. */
export function brandRootBlock(t: typeof tokens = tokens): string {
  const c = t.color;
  const vars: Array<[string, string]> = [
    ["--bg", c.bg.base],
    ["--surface", c.bg.raised],
    ["--surface2", c.bg.overlay],
    ["--border", c.border.muted],
    ["--accent", c.support.patriotBright],
    ["--accent-soft", tint(c.support.patriotBright, 0.14)],
    ["--green", c.state.success],
    ["--green-soft", c.brand.soft],
    ["--red", c.state.danger],
    ["--red-soft", tint(c.state.danger, 0.14)],
    ["--yellow", c.state.warning],
    ["--yellow-soft", tint(c.state.warning, 0.14)],
    ["--text", c.text.body],
    ["--heading", c.text.heading],
    // text.muted (25% white) is too faint for captions; editorial is the
    // brand's readable secondary text.
    ["--text-muted", c.text.editorial],
    ["--mono", t.font.mono],
    ["--font-body", t.font.body],
  ];
  return `:root {\n${vars.map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`;
}

/** Replaces the deck template's first `:root` block with the brand one. */
export function applyBrand(html: string, t: typeof tokens = tokens): string {
  if (!ROOT_BLOCK_RE.test(html)) {
    throw new Error("applyBrand: no :root block found in the built reel");
  }
  return html.replace(ROOT_BLOCK_RE, brandRootBlock(t));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name = args.find((a) => !a.startsWith("--"));
  const final = args.includes("--final");
  const pluginDir = process.env.SIZZLE_PLUGIN_DIR;
  if (!name || !NAME_RE.test(name)) {
    console.error(
      "usage: bun scripts/build-reel.ts <kebab-case-name> [--final]",
    );
    process.exit(2);
  }
  const builder = pluginDir ? join(pluginDir, "scripts", "build_deck.py") : "";
  if (!pluginDir || !existsSync(builder)) {
    console.error(
      "build-reel: set SIZZLE_PLUGIN_DIR to the sizzle plugin directory (it must contain scripts/build_deck.py)",
    );
    process.exit(2);
  }
  const siteDir = join(import.meta.dirname, "..");
  const source = join(siteDir, "reels", `${name}.sizzle.json`);
  if (!existsSync(source)) {
    console.error(`build-reel: no deck source at ${source}`);
    process.exit(2);
  }
  const built = join(siteDir, "reels", `${name}.sizzle.html`);
  const outDir = join(siteDir, "public", "reels");
  const out = join(outDir, `${name}.sizzle.html`);

  const proc = Bun.spawnSync(
    ["python3", builder, source, "--no-brand", ...(final ? ["--final"] : [])],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);

  await Bun.write(built, applyBrand(await Bun.file(built).text()));
  mkdirSync(outDir, { recursive: true });
  renameSync(built, out);
  console.log(`build-reel: wrote ${out}`);
}
