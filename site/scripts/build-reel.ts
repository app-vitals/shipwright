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
 *   - every narration is spoken in the one reel voice (site/reels/voice.json,
 *     an open model that runs on a CPU on Linux and macOS) and written as
 *     audio files under site/public/reels/<name>/, referenced by relative
 *     URL, so the browser fetches a clip only when it plays;
 *   - the reel is stamped with a hash of its source and the voice, which is
 *     how scripts/reels.unit.test.ts knows a built reel is out of date.
 * See site/reels/README.md.
 *
 *   cd site && SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts <name>
 *   cd site && SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts --stale
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import tokens from "../brand/tokens.json";
import {
  ensureVoiceFiles,
  parseVoiceConfig,
  type VoiceConfig,
  type VoiceFiles,
  voiceIdentity,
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

export interface DeckPart {
  role: "main" | "detail";
  narration: string;
}

interface DeckSource {
  slides: Array<{ narration: string; detail?: { narration: string } }>;
}

/**
 * A deck's narrated parts in the order they appear in the built reel: for
 * each slide its detail layer, when it has one, and then the slide itself.
 */
export function deckParts(deck: DeckSource): DeckPart[] {
  const parts: DeckPart[] = [];
  for (const slide of deck.slides) {
    if (slide.detail) {
      parts.push({ role: "detail", narration: slide.detail.narration });
    }
    parts.push({ role: "main", narration: slide.narration });
  }
  return parts;
}

/** "about 3 minutes": the length shown on a reel's start screen. */
export function durationLabel(seconds: number): string {
  if (seconds < 50) {
    return `about ${Math.max(5, Math.round(seconds / 5) * 5)} seconds`;
  }
  const minutes = seconds / 60;
  return minutes < 1.5
    ? "about 1 minute"
    : `about ${Math.round(minutes)} minutes`;
}

const NARRATION_RE =
  /(<p class="narration" data-part="(main|detail)" data-seconds=")[0-9.]+(">[^<]*<\/p>)/g;
const META_RE = /(<div class="meta">\d+ slides? &middot; )about [^<]*(<\/div>)/;

/**
 * Points each narrated part of a silent reel at its audio clip,
 * `<name>/NN.m4a` in document order, and records how long each clip runs, so
 * the player times a slide by its real narration. `clips` holds one entry per
 * part in the order of `deckParts`. Throws when the reel's parts are not the
 * ones expected, so a template change cannot ship a reel with the wrong audio.
 */
export function addNarration(
  html: string,
  name: string,
  clips: ReadonlyArray<{ role: DeckPart["role"]; seconds: number }>,
): string {
  if (/<audio\b[^>]*\ssrc=/.test(html)) {
    throw new Error("addNarration: the reel already carries audio");
  }
  let index = 0;
  const out = html.replace(
    NARRATION_RE,
    (whole, head: string, role: string, tail: string) => {
      const clip = clips[index];
      if (!clip || clip.role !== role) {
        index = Number.NaN;
        return whole;
      }
      index += 1;
      const file = `${name}/${String(index).padStart(2, "0")}.m4a`;
      return `${head}${clip.seconds.toFixed(2)}${tail}\n<audio data-part="${role}" preload="none" src="${file}"></audio>`;
    },
  );
  if (index !== clips.length) {
    throw new Error(
      `addNarration: the reel's narrated parts do not match its ${clips.length} clip(s)`,
    );
  }
  if (!META_RE.test(out)) {
    throw new Error("addNarration: no start-screen length found in the reel");
  }
  const mainSeconds = clips
    .filter((clip) => clip.role === "main")
    .reduce((sum, clip) => sum + clip.seconds, 0);
  return out.replace(
    META_RE,
    (_m, head: string, tail: string) =>
      `${head}${durationLabel(mainSeconds)}${tail}`,
  );
}

/**
 * A hash of everything a built reel is made from that its author controls:
 * the deck (whitespace and key layout aside) and the voice. A built reel
 * whose stamp differs from this is out of date.
 */
export function reelStamp(deckJson: string, voice: VoiceConfig): string {
  return createHash("sha256")
    .update(JSON.stringify(JSON.parse(deckJson)))
    .update("\n")
    .update(voiceIdentity(voice))
    .digest("hex");
}

const STAMP_RE = /<meta name="reel-source" content="([0-9a-f]{64})" \/>/;

/** Records the stamp in the reel's head. Throws when there is no head. */
export function stampReel(html: string, stamp: string): string {
  if (!/^[0-9a-f]{64}$/.test(stamp)) {
    throw new Error("stampReel: the stamp must be a sha256 hex string");
  }
  if (STAMP_RE.test(html) || !html.includes("</head>")) {
    throw new Error("stampReel: the reel has no head, or is already stamped");
  }
  return html.replace(
    "</head>",
    `<meta name="reel-source" content="${stamp}" />\n</head>`,
  );
}

/** The stamp a built reel carries, or null when it has none. */
export function readStamp(html: string): string | null {
  return STAMP_RE.exec(html)?.[1] ?? null;
}

/** Names of the deck sources in `reelsDir`, sorted. */
export function reelNames(reelsDir: string): string[] {
  return readdirSync(reelsDir)
    .filter((file) => file.endsWith(".sizzle.json"))
    .map((file) => file.replace(/\.sizzle\.json$/, ""))
    .sort();
}

/** Reels in `siteDir` that are not built, or were built from another source or voice. */
export function staleReels(siteDir: string, voice: VoiceConfig): string[] {
  const reelsDir = join(siteDir, "reels");
  return reelNames(reelsDir).filter((name) => {
    const built = join(siteDir, "public", "reels", `${name}.sizzle.html`);
    if (!existsSync(built)) return true;
    const source = readFileSync(join(reelsDir, `${name}.sizzle.json`), "utf8");
    return readStamp(readFileSync(built, "utf8")) !== reelStamp(source, voice);
  });
}

function fail(message: string, code = 1): never {
  console.error(`build-reel: ${message}`);
  process.exit(code);
}

function run(cmd: string[], what: string, stdin?: string): void {
  const proc = Bun.spawnSync(cmd, {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) fail(`${what} failed (exit ${proc.exitCode})`);
}

interface BuildContext {
  siteDir: string;
  builder: string;
  python: string;
  voice: VoiceConfig;
  files: VoiceFiles;
}

/** Builds one reel into site/public/reels/. Exits non-zero when it cannot. */
async function buildReel(name: string, ctx: BuildContext): Promise<void> {
  const source = join(ctx.siteDir, "reels", `${name}.sizzle.json`);
  if (!existsSync(source)) fail(`no deck source at ${source}`, 2);
  const deckJson = readFileSync(source, "utf8");
  const parts = deckParts(JSON.parse(deckJson));
  const outDir = join(ctx.siteDir, "public", "reels");
  const out = join(outDir, `${name}.sizzle.html`);
  const work = mkdtempSync(join(tmpdir(), `reel-${name}-`));
  try {
    const silent = join(work, "deck.html");
    run(
      [
        "python3",
        ctx.builder,
        source,
        "--no-brand",
        "--no-audio",
        "-o",
        silent,
      ],
      "the deck build",
    );
    run(
      [
        ctx.python,
        join(import.meta.dirname, "reel-narrate.py"),
        ctx.files.model,
        ctx.files.voices,
        ctx.voice.voice,
        ctx.voice.lang,
        String(ctx.voice.speed),
        work,
      ],
      `narration (it needs the packages in scripts/reel-requirements.txt; set REEL_PYTHON to the Python that has them)`,
      JSON.stringify(parts.map((part) => part.narration)),
    );
    const clips = parts.map((part, i) => {
      const stem = join(work, String(i + 1).padStart(2, "0"));
      run(
        [
          "ffmpeg",
          "-y",
          "-loglevel",
          "error",
          "-i",
          `${stem}.wav`,
          "-ac",
          "1",
          "-c:a",
          "aac",
          "-b:a",
          "48k",
          "-movflags",
          "+faststart",
          `${stem}.m4a`,
        ],
        "audio encoding with ffmpeg",
      );
      const bytes = new Uint8Array(readFileSync(`${stem}.m4a`));
      const seconds = m4aSeconds(bytes);
      if (seconds <= 0) fail(`clip ${i + 1} of ${name} could not be measured`);
      return { role: part.role, seconds, bytes };
    });
    const seconds = clips.reduce((sum, clip) => sum + clip.seconds, 0);
    if (seconds > MAX_REEL_SECONDS) {
      fail(
        `${name} runs ${Math.round(seconds)}s with every detail layer; the limit is ${MAX_REEL_SECONDS}s. Cut narration and rebuild.`,
      );
    }
    const html = stampReel(
      addNarration(
        applyLogo(applyBrandStyles(applyBrand(readFileSync(silent, "utf8")))),
        name,
        clips,
      ),
      reelStamp(deckJson, ctx.voice),
    );
    rmSync(join(outDir, name), { recursive: true, force: true });
    mkdirSync(join(outDir, name), { recursive: true });
    for (const [i, clip] of clips.entries()) {
      const file = `${String(i + 1).padStart(2, "0")}.m4a`;
      await Bun.write(join(outDir, name, file), clip.bytes);
    }
    await Bun.write(out, html);
    console.log(
      `build-reel: wrote ${out} and ${clips.length} audio clip(s) (${Math.round(seconds)}s of narration, limit ${MAX_REEL_SECONDS}s)`,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name = args.find((a) => !a.startsWith("--"));
  const stale = args.includes("--stale");
  const siteDir = join(import.meta.dirname, "..");
  if (stale === Boolean(name) || (name && !NAME_RE.test(name))) {
    fail("usage: bun scripts/build-reel.ts <kebab-case-name> | --stale", 2);
  }
  const voice = parseVoiceConfig(
    readFileSync(join(siteDir, "reels", "voice.json"), "utf8"),
  );
  const names = name ? [name] : staleReels(siteDir, voice);
  if (names.length === 0) {
    console.log("build-reel: every reel is built from its current source.");
    process.exit(0);
  }
  const pluginDir = process.env.SIZZLE_PLUGIN_DIR;
  const builder = pluginDir ? join(pluginDir, "scripts", "build_deck.py") : "";
  if (!pluginDir || !existsSync(builder)) {
    fail(
      "set SIZZLE_PLUGIN_DIR to the sizzle plugin directory (it must contain scripts/build_deck.py)",
      2,
    );
  }
  if (!Bun.which("ffmpeg")) fail("ffmpeg is needed to encode the narration", 2);
  const files = await ensureVoiceFiles(
    voice,
    process.env.REEL_VOICE_DIR ??
      join(homedir(), ".cache", "shipwright-reel-voice"),
  ).catch((error) =>
    fail(error instanceof Error ? error.message : String(error)),
  );
  const ctx: BuildContext = {
    siteDir,
    builder,
    python: process.env.REEL_PYTHON ?? "python3",
    voice,
    files,
  };
  for (const reel of names) await buildReel(reel, ctx);
  console.log(`build-reel: built ${names.length} reel(s): ${names.join(", ")}`);
}
