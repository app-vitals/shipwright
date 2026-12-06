/**
 * site/scripts/reel-voice.ts
 *
 * Keeps every reel in the same voice.
 *
 * Reels are narrated with the building Mac's system voice. That voice is not one
 * of the named voices a script can select, so it cannot be pinned by name: the
 * only way to know a build will sound like the published reels is to listen to
 * what the machine actually produces. This module speaks a fixed test sentence,
 * reduces the audio to a fingerprint, and compares it with the fingerprints
 * recorded in site/reels/voice.json. build-reel.ts refuses to build on a
 * mismatch, so a changed system voice (or a different machine) cannot silently
 * ship a reel that sounds different.
 *
 * Synthesis is not perfectly repeatable: now and then a run differs by a few
 * milliseconds. The reference therefore holds every fingerprint seen when it was
 * recorded, and the check retries. A pass means "the same voice, as far as a
 * test sentence can tell"; it is a guard, not a proof.
 */

import { createHash } from "node:crypto";

export interface VoiceReference {
  /** The sentence spoken for the check. Changing it invalidates the fingerprints. */
  sentence: string;
  /** Fingerprints the reference voice has produced for that sentence. */
  fingerprints: string[];
}

/** Speaks a sentence and returns the AIFF bytes; throws when it cannot. */
export type Synthesize = (sentence: string) => Promise<Uint8Array>;

/** The 16-bit samples of an AIFF file's sound chunk; throws if it has none. */
export function aiffSamples(bytes: Uint8Array): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) =>
    String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "FORM") {
    throw new Error("aiffSamples: not an AIFF file");
  }
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4);
    if (tag(at) === "SSND") {
      // The chunk body starts with an 8-byte offset/block-size header.
      const start = at + 16;
      const count = Math.floor(
        (Math.min(at + 8 + size, bytes.length) - start) / 2,
      );
      const samples = new Int16Array(Math.max(count, 0));
      for (let i = 0; i < samples.length; i++) {
        samples[i] = view.getInt16(start + i * 2);
      }
      return samples;
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("aiffSamples: no sound chunk found");
}

/** Samples with leading and trailing silence removed. */
export function trimSilence(samples: Int16Array): Int16Array {
  let start = 0;
  while (start < samples.length && samples[start] === 0) start++;
  let end = samples.length;
  while (end > start && samples[end - 1] === 0) end--;
  return samples.subarray(start, end);
}

/** A fingerprint of spoken audio: the hash of its samples, silence trimmed. */
export function voiceFingerprint(aiff: Uint8Array): string {
  const samples = trimSilence(aiffSamples(aiff));
  if (samples.length === 0)
    throw new Error("voiceFingerprint: the clip is silent");
  const raw = new Uint8Array(
    samples.buffer,
    samples.byteOffset,
    samples.byteLength,
  );
  return createHash("sha256").update(raw).digest("hex");
}

export interface VoiceCheck {
  ok: boolean;
  /** Fingerprints produced during the check, in order. */
  seen: string[];
}

/**
 * Speaks the reference sentence up to `attempts` times and passes as soon as
 * one fingerprint is among the recorded ones.
 */
export async function checkVoice(
  reference: VoiceReference,
  synthesize: Synthesize,
  attempts = 4,
): Promise<VoiceCheck> {
  const accepted = new Set(reference.fingerprints);
  const seen: string[] = [];
  for (let i = 0; i < attempts; i++) {
    const fingerprint = voiceFingerprint(await synthesize(reference.sentence));
    seen.push(fingerprint);
    if (accepted.has(fingerprint)) return { ok: true, seen };
  }
  return { ok: false, seen };
}

/** Speaks the sentence `runs` times and returns every distinct fingerprint. */
export async function recordVoice(
  sentence: string,
  synthesize: Synthesize,
  runs = 12,
): Promise<string[]> {
  const found = new Set<string>();
  for (let i = 0; i < runs; i++) {
    found.add(voiceFingerprint(await synthesize(sentence)));
  }
  return [...found].sort();
}

/** Validates the shape of site/reels/voice.json. */
export function parseVoiceReference(json: string): VoiceReference {
  const data = JSON.parse(json) as Partial<VoiceReference>;
  if (typeof data.sentence !== "string" || data.sentence.trim() === "") {
    throw new Error("voice reference: `sentence` must be a non-empty string");
  }
  if (
    !Array.isArray(data.fingerprints) ||
    data.fingerprints.length === 0 ||
    !data.fingerprints.every(
      (f) => typeof f === "string" && /^[0-9a-f]{64}$/.test(f),
    )
  ) {
    throw new Error(
      "voice reference: `fingerprints` must be a non-empty list of sha256 hex strings",
    );
  }
  return { sentence: data.sentence, fingerprints: data.fingerprints };
}
