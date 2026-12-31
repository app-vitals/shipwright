#!/usr/bin/env bun
/**
 * site/scripts/build-reel.ts
 *
 * Builds one narrated reel for the docs site:
 *   site/reels/<name>.sizzle.json  ->  site/public/reels/<name>.sizzle.html
 *
 * The deck is rendered by the `sizzle` plugin's build_deck.py, then:
 *   - its default palette is replaced with Shipwright Harness brand tokens and
 *     the brand rules in site/brand/BRAND.md are applied (green as the hero
 *     colour, navy text on green buttons, the display and label fonts), so
 *     the reel matches the site and passes brand-lint;
 *   - the Shipwright Harness logo lockup is added to the top bar of every
 *     slide and to the start screen, so a reel is recognisably ours wherever
 *     it is opened;
 *   - the narration audio it embeds as base64 is written out as files under
 *     site/public/reels/<name>/ and referenced by relative URL. Megabytes of
 *     base64 text trip text scanners by chance and bloat diffs; binary audio
 *     files do neither, and the browser fetches a clip only when it plays.
 * See site/reels/README.md.
 *
 *   cd site && SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts <name> [--final]
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tokens from "../brand/tokens.json";
import {
  checkVoice,
  parseVoiceReference,
  recordVoice,
  type Synthesize,
} from "./reel-voice";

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
    // BRAND.md: green is the hero. The accent drives the Start/Play buttons,
    // the progress bar, focus rings and highlighted boxes.
    ["--accent", c.brand.default],
    ["--accent-strong", c.brand.strong],
    ["--accent-soft", c.brand.soft],
    ["--on-accent", c.brand.onBrandText],
    // Blue stays a supporting colour, for "info" callouts and figures only.
    ["--info", c.support.patriotBright],
    ["--info-soft", tint(c.support.patriotBright, 0.14)],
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
    ["--font-display", t.font.display],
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

/**
 * The brand's web fonts, loaded the same way the site's own pages load them
 * (site/src/layouts/BaseLayout.astro): Space Grotesk and JetBrains Mono from
 * Google Fonts, General Sans from Fontshare.
 */
export const FONT_LINKS = [
  '<link rel="preconnect" href="https://fonts.googleapis.com" />',
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />',
  '<link rel="preconnect" href="https://api.fontshare.com" crossorigin />',
  '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" />',
  "<!-- nosemgrep: html.security.audit.missing-integrity.missing-integrity -- font stylesheet at an unversioned URL the provider can regenerate, so a fixed hash would block the font after any change -->",
  '<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=general-sans@400,500,600&display=swap" />',
].join("\n");

/**
 * Brand rules from site/brand/BRAND.md that the deck template does not know:
 * the CTA pairing, blue as a supporting colour, the display and label type,
 * and readable (80%) text for anything read at length.
 */
const BRAND_CSS = `
/* Shipwright Harness brand rules (added by site/scripts/build-reel.ts) */
.btn.primary { color: var(--on-accent); }
.btn.primary:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); }
.callout.blue { background: var(--info-soft); border-color: var(--info); }
.callout.blue .callout-title, .stat-card.info .value, .keyword { color: var(--info); }
.slide h2, .start h1, .big, .stat-card .value, .phase-content h4, .tl-item h4, .deck-bar strong { font-family: var(--font-display); letter-spacing: -0.01em; }
.start h1, .stat-card .value { font-weight: 700; }
.detail-label, .callout-title, .stat-card .label, .ba-card .ba-title, .tl-label, .arch-box .arch-label, .start .meta, th { font-family: var(--mono); font-weight: 500; }
.caption, .phase-content p, .tl-item p, .narration { color: var(--text); }
`;

/**
 * Loads the brand fonts and appends the brand rules to the reel's styles.
 * Throws when the template has no <style> block to anchor on.
 */
export function applyBrandStyles(html: string): string {
  if (!html.includes("<style>") || !html.includes("</style>")) {
    throw new Error(
      "applyBrandStyles: no <style> block found in the built reel",
    );
  }
  return html
    .replace("<style>", `${FONT_LINKS}\n<style>`)
    .replace("</style>", `${BRAND_CSS}</style>`);
}

const LOGO_SRC = "/shipwright-icon.svg";
const BAR_OPEN = '<header class="deck-bar">';
const START_OPEN_RE = /<div class="start" id="start">/;

const LOGO_CSS = `
/* Shipwright Harness lockup (added by site/scripts/build-reel.ts) */
.sw-lockup { display: inline-flex; align-items: center; gap: 8px; color: var(--heading); font-family: var(--font-display); letter-spacing: -0.01em; text-decoration: none; white-space: nowrap; }
.sw-lockup img { border-radius: 6px; display: block; }
.sw-lockup b { font-weight: 700; }
.sw-lockup span { color: var(--accent); font-weight: 500; }
.deck-bar .sw-bar-left { display: flex; align-items: center; gap: 14px; min-width: 0; }
.deck-bar .sw-bar-left strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-left: 14px; border-left: 1px solid var(--border); }
.deck-bar .sw-lockup { font-size: 14px; }
.start .sw-lockup { font-size: 20px; gap: 10px; margin-bottom: 6px; }
@media (max-width: 520px) { .deck-bar .sw-lockup b { display: none; } }
`;

/** The logo lockup: the icon plus the "Shipwright Harness" wordmark. */
export function logoLockup(size: number): string {
  return `<a class="sw-lockup" href="/" target="_blank" rel="noopener" aria-label="Shipwright Harness"><img src="${LOGO_SRC}" alt="" width="${size}" height="${size}" /><b>Shipwright <span>Harness</span></b></a>`;
}

/**
 * Adds the logo lockup to the reel's top bar (shown on every slide) and above
 * the title on its start screen. Throws when the deck template no longer has
 * the markup this expects, so a template change cannot ship an unbranded reel.
 */
export function applyLogo(html: string): string {
  const barAt = html.indexOf(BAR_OPEN);
  const titleMatch =
    barAt < 0
      ? null
      : // sizzle 2.1 wraps the title in its own (empty, when unbranded) bar group.
        /^(\s*)(?:<span class="bar-left">)?(<strong>[\s\S]*?<\/strong>)(?:<\/span>)?/.exec(
          html.slice(barAt + BAR_OPEN.length),
        );
  if (barAt < 0 || !titleMatch) {
    throw new Error("applyLogo: no deck-bar title found in the built reel");
  }
  if (!START_OPEN_RE.test(html)) {
    throw new Error("applyLogo: no start screen found in the built reel");
  }
  if (!html.includes("</style>")) {
    throw new Error("applyLogo: no <style> block found in the built reel");
  }
  const [whole, indent, title] = titleMatch;
  const barStart = barAt + BAR_OPEN.length;
  const withBar = `${html.slice(0, barStart)}${indent}<span class="sw-bar-left">${logoLockup(22)}${title}</span>${html.slice(barStart + whole.length)}`;
  return withBar
    .replace(START_OPEN_RE, (open) => `${open}\n  ${logoLockup(34)}`)
    .replace("</style>", `${LOGO_CSS}</style>`);
}

/** Longest a reel may run with every detail layer opened, in seconds. */
export const MAX_REEL_SECONDS = 300;

/**
 * Length of an .m4a clip in seconds, read from its `mvhd` header (timescale and
 * duration). Returns 0 when the header is missing, so a caller that sums clips
 * should treat 0 as "could not measure".
 */
export function m4aSeconds(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 4; i + 32 < bytes.length; i++) {
    // "mvhd"
    if (
      bytes[i] !== 0x6d ||
      bytes[i + 1] !== 0x76 ||
      bytes[i + 2] !== 0x68 ||
      bytes[i + 3] !== 0x64
    )
      continue;
    const version = bytes[i + 4];
    if (version === 1) {
      if (i + 40 > bytes.length) return 0;
      const timescale = view.getUint32(i + 24);
      const duration = Number(view.getBigUint64(i + 28));
      return timescale > 0 ? duration / timescale : 0;
    }
    const timescale = view.getUint32(i + 16);
    const duration = view.getUint32(i + 20);
    return timescale > 0 ? duration / timescale : 0;
  }
  return 0;
}

const AUDIO_SRC_RE =
  /(<audio\b[^>]*?)\spreload="[^"]*"([^>]*?\ssrc=")data:audio\/mp4;base64,([A-Za-z0-9+/=]+)(")/g;

export interface ExtractedAudio {
  /** The reel HTML with each embedded clip replaced by a relative URL. */
  html: string;
  /** Clips to write beside the reel, in document order. */
  files: Array<{ path: string; bytes: Uint8Array }>;
}

/**
 * Moves every embedded narration clip out of the reel into `<name>/NN.m4a`
 * (relative to the reel) and stops the browser preloading them. Throws if any
 * base64 audio is left behind, so a template change cannot silently ship one.
 */
export function extractAudio(html: string, name: string): ExtractedAudio {
  const files: ExtractedAudio["files"] = [];
  const out = html.replace(
    AUDIO_SRC_RE,
    (_m, head: string, mid: string, b64: string, tail: string) => {
      const path = `${name}/${String(files.length + 1).padStart(2, "0")}.m4a`;
      files.push({ path, bytes: new Uint8Array(Buffer.from(b64, "base64")) });
      return `${head} preload="none"${mid}${path}${tail}`;
    },
  );
  if (/data:audio\//.test(out)) {
    throw new Error("extractAudio: the reel still embeds audio as a data: URI");
  }
  return { html: out, files };
}

/** Speaks a sentence with this machine's system voice (macOS `say`). */
const sayToAiff: Synthesize = async (sentence) => {
  const path = join(
    tmpdir(),
    `reel-voice-${process.pid}-${performance.now()}.aiff`,
  );
  const proc = Bun.spawnSync(["say", "-o", path, sentence], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `say failed: ${proc.stderr.toString().trim() || "no output"}`,
    );
  }
  try {
    return new Uint8Array(readFileSync(path));
  } finally {
    rmSync(path, { force: true });
  }
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name = args.find((a) => !a.startsWith("--"));
  const final = args.includes("--final");
  const pluginDir = process.env.SIZZLE_PLUGIN_DIR;
  const voicePath = join(import.meta.dirname, "..", "reels", "voice.json");

  if (args.includes("--record-voice")) {
    // Deliberate change of reference voice. Rebuild every reel afterwards.
    const current = parseVoiceReference(readFileSync(voicePath, "utf8"));
    const fingerprints = await recordVoice(current.sentence, sayToAiff, 60);
    const raw = JSON.parse(readFileSync(voicePath, "utf8"));
    await Bun.write(
      voicePath,
      `${JSON.stringify({ ...raw, fingerprints }, null, 2)}\n`,
    );
    console.log(
      `build-reel: recorded ${fingerprints.length} fingerprint(s) of this machine's voice in ${voicePath}. Rebuild every reel so they all match.`,
    );
    process.exit(0);
  }
  if (!name || !NAME_RE.test(name)) {
    console.error(
      "usage: bun scripts/build-reel.ts <kebab-case-name> [--final] | --record-voice",
    );
    process.exit(2);
  }
  if (!final) {
    // Every reel must be in the same voice; see reel-voice.ts.
    let check: Awaited<ReturnType<typeof checkVoice>>;
    try {
      check = await checkVoice(
        parseVoiceReference(readFileSync(voicePath, "utf8")),
        sayToAiff,
      );
    } catch (error) {
      console.error(
        `build-reel: could not check this machine's voice (${error instanceof Error ? error.message : error}). Reels are narrated with the reference Mac's system voice; build them there.`,
      );
      process.exit(1);
    }
    if (!check.ok) {
      console.error(
        "build-reel: this machine's system voice does not match the voice the published reels use (site/reels/voice.json), so nothing was built.\n" +
          "  - Built on a different Mac, or the system voice was changed? Restore it (System Settings, Accessibility, Spoken Content, System Voice) and try again.\n" +
          "  - Changing the voice on purpose? Run `bun scripts/build-reel.ts --record-voice`, then rebuild every reel.",
      );
      process.exit(1);
    }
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

  const branded = applyLogo(
    applyBrandStyles(applyBrand(await Bun.file(built).text())),
  );
  const { html, files } = extractAudio(branded, name);
  rmSync(built);
  const seconds = files.reduce((sum, file) => sum + m4aSeconds(file.bytes), 0);
  if (seconds > MAX_REEL_SECONDS) {
    console.error(
      `build-reel: ${name} runs ${Math.round(seconds)}s with every detail layer; the limit is ${MAX_REEL_SECONDS}s. Cut narration and rebuild.`,
    );
    process.exit(1);
  }
  rmSync(join(outDir, name), { recursive: true, force: true });
  mkdirSync(join(outDir, name), { recursive: true });
  for (const file of files)
    await Bun.write(join(outDir, file.path), file.bytes);
  await Bun.write(out, html);
  console.log(
    `build-reel: ${files.length} audio clip(s) in ${join(outDir, name)}`,
  );
  console.log(
    `build-reel: wrote ${out} (${Math.round(seconds)}s of narration, limit ${MAX_REEL_SECONDS}s)`,
  );
}
