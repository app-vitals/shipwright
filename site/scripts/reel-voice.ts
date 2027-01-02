/**
 * site/scripts/reel-voice.ts
 *
 * Keeps every reel in the same voice.
 *
 * Reels are narrated with Kokoro, an open (Apache-2.0) text-to-speech model
 * that runs on a CPU on Linux and macOS, so a reel sounds the same wherever it
 * is built: a laptop, an agent's sandbox or CI. site/reels/voice.json names
 * the voice and pins the two model files by sha256. This module validates that
 * file, fetches the model files once into a cache directory and refuses any
 * file whose checksum does not match, so a changed download cannot ship a reel
 * that sounds different.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

export interface VoiceFile {
  /** Where the file is downloaded from. */
  url: string;
  /** The sha256 the downloaded file must have. */
  sha256: string;
}

export interface VoiceConfig {
  engine: "kokoro-onnx";
  /** The Kokoro voice name, for example `af_sarah`. */
  voice: string;
  /** The language the text is spoken as, for example `en-us`. */
  lang: string;
  /** Speaking rate; 1 is the voice's natural pace. */
  speed: number;
  model: VoiceFile;
  voices: VoiceFile;
}

function parseVoiceFile(value: unknown, key: string): VoiceFile {
  const file = (value ?? {}) as Partial<VoiceFile>;
  let https = false;
  try {
    https = new URL(String(file.url)).protocol === "https:";
  } catch {
    https = false;
  }
  if (typeof file.url !== "string" || !https) {
    throw new Error(`voice config: \`${key}.url\` must be an https URL`);
  }
  if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) {
    throw new Error(
      `voice config: \`${key}.sha256\` must be a sha256 hex string`,
    );
  }
  return { url: file.url, sha256: file.sha256 };
}

/** Validates the shape of site/reels/voice.json. */
export function parseVoiceConfig(json: string): VoiceConfig {
  const data = JSON.parse(json) as Partial<VoiceConfig>;
  if (data.engine !== "kokoro-onnx") {
    throw new Error('voice config: `engine` must be "kokoro-onnx"');
  }
  if (typeof data.voice !== "string" || !/^[a-z]{2}_[a-z]+$/.test(data.voice)) {
    throw new Error("voice config: `voice` must be a Kokoro voice name");
  }
  if (
    typeof data.lang !== "string" ||
    !/^[a-z]{2}(-[a-z]{2})?$/.test(data.lang)
  ) {
    throw new Error("voice config: `lang` must be a language code");
  }
  if (
    typeof data.speed !== "number" ||
    !(data.speed >= 0.5 && data.speed <= 2)
  ) {
    throw new Error("voice config: `speed` must be a number from 0.5 to 2");
  }
  return {
    engine: data.engine,
    voice: data.voice,
    lang: data.lang,
    speed: data.speed,
    model: parseVoiceFile(data.model, "model"),
    voices: parseVoiceFile(data.voices, "voices"),
  };
}

/**
 * Everything that decides how a reel sounds, as one stable string. Two builds
 * with the same identity are in the same voice.
 */
export function voiceIdentity(config: VoiceConfig): string {
  return [
    config.engine,
    config.voice,
    config.lang,
    String(config.speed),
    config.model.sha256,
    config.voices.sha256,
  ].join("|");
}

/** The sha256 of a file, read as a stream so a large model fits in memory. */
export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** Fetches `url` into the file at `dest`; throws when it cannot. */
export type Download = (url: string, dest: string) => Promise<void>;

const fetchTo: Download = async (url, dest) => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`download failed with HTTP ${response.status}: ${url}`);
  }
  await Bun.write(dest, response);
};

export interface VoiceFiles {
  /** Path of the model file on disk. */
  model: string;
  /** Path of the voices file on disk. */
  voices: string;
}

/**
 * Makes sure both model files are in `dir` with the pinned checksums,
 * downloading whichever is missing or wrong. A file that still does not match
 * after a fresh download is removed and the call throws.
 */
export async function ensureVoiceFiles(
  config: VoiceConfig,
  dir: string,
  download: Download = fetchTo,
): Promise<VoiceFiles> {
  mkdirSync(dir, { recursive: true });
  const ensure = async (file: VoiceFile): Promise<string> => {
    const path = join(dir, basename(new URL(file.url).pathname));
    if (existsSync(path) && (await sha256OfFile(path)) === file.sha256) {
      return path;
    }
    const partial = `${path}.download`;
    rmSync(partial, { force: true });
    await download(file.url, partial);
    const got = existsSync(partial) ? await sha256OfFile(partial) : "missing";
    if (got !== file.sha256) {
      rmSync(partial, { force: true });
      throw new Error(
        `voice file ${basename(path)} has sha256 ${got}, expected ${file.sha256}; nothing was kept`,
      );
    }
    renameSync(partial, path);
    return path;
  };
  return {
    model: await ensure(config.model),
    voices: await ensure(config.voices),
  };
}
