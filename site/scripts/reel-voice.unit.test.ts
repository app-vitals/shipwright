import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  aiffSamples,
  checkVoice,
  parseVoiceReference,
  recordVoice,
  trimSilence,
  voiceFingerprint,
} from "./reel-voice";

/** A minimal AIFF file holding the given 16-bit samples. */
function aiff(samples: number[], extraChunk = true): Uint8Array {
  const sound = 8 + samples.length * 2;
  const filler = extraChunk ? 8 + 5 + 1 : 0; // an odd-sized chunk, padded
  const bytes = new Uint8Array(12 + filler + 8 + sound);
  const view = new DataView(bytes.buffer);
  const put = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  put(0, "FORM");
  view.setUint32(4, bytes.length - 8);
  put(8, "AIFF");
  let at = 12;
  if (extraChunk) {
    put(at, "FLLR");
    view.setUint32(at + 4, 5);
    at += 8 + 6;
  }
  put(at, "SSND");
  view.setUint32(at + 4, sound);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(at + 16 + i * 2, samples[i] as number);
  }
  return bytes;
}

describe("aiffSamples", () => {
  test("reads the sound chunk, skipping other chunks and their padding", () => {
    expect([...aiffSamples(aiff([1, -2, 300]))]).toEqual([1, -2, 300]);
    expect([...aiffSamples(aiff([7], false))]).toEqual([7]);
  });

  test("rejects anything that is not an AIFF file with sound", () => {
    expect(() => aiffSamples(new Uint8Array(4))).toThrow(/not an AIFF/);
    expect(() => aiffSamples(new TextEncoder().encode("RIFFxxxxWAVE"))).toThrow(
      /not an AIFF/,
    );
    const noSound = aiff([1]);
    noSound.set([0x58, 0x58, 0x58, 0x58], 26); // overwrite "SSND"
    expect(() => aiffSamples(noSound)).toThrow(/no sound chunk/);
  });
});

describe("trimSilence and voiceFingerprint", () => {
  test("silence before and after the speech does not change the fingerprint", () => {
    expect([...trimSilence(new Int16Array([0, 0, 5, 0, 6, 0]))]).toEqual([
      5, 0, 6,
    ]);
    expect(voiceFingerprint(aiff([0, 0, 5, 0, 6, 0, 0]))).toBe(
      voiceFingerprint(aiff([5, 0, 6])),
    );
  });

  test("different audio gives a different fingerprint", () => {
    expect(voiceFingerprint(aiff([5, 0, 6]))).not.toBe(
      voiceFingerprint(aiff([5, 0, 7])),
    );
    expect(voiceFingerprint(aiff([5, 0, 6]))).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a silent clip is an error, not a fingerprint", () => {
    expect(() => voiceFingerprint(aiff([0, 0, 0]))).toThrow(/silent/);
  });
});

describe("checkVoice", () => {
  const good = aiff([5, 0, 6]);
  const other = aiff([9, 9, 9]);
  const reference = {
    sentence: "Test.",
    fingerprints: [voiceFingerprint(good)],
  };

  test("passes on the first matching attempt and stops", async () => {
    let calls = 0;
    const result = await checkVoice(reference, async () => {
      calls++;
      return good;
    });
    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
  });

  test("retries past an occasional different run", async () => {
    const clips = [other, good];
    const result = await checkVoice(
      reference,
      async () => clips.shift() ?? good,
    );
    expect(result).toEqual({
      ok: true,
      seen: [voiceFingerprint(other), voiceFingerprint(good)],
    });
  });

  test("fails after every attempt when the voice is different", async () => {
    let calls = 0;
    const result = await checkVoice(
      reference,
      async () => {
        calls++;
        return other;
      },
      3,
    );
    expect(result.ok).toBe(false);
    expect(calls).toBe(3);
    expect(result.seen).toEqual(Array(3).fill(voiceFingerprint(other)));
  });

  test("speaks the reference sentence", async () => {
    const spoken: string[] = [];
    await checkVoice(reference, async (sentence) => {
      spoken.push(sentence);
      return good;
    });
    expect(spoken).toEqual(["Test."]);
  });
});

describe("recordVoice", () => {
  test("returns each distinct fingerprint once, sorted", async () => {
    const clips = [aiff([1, 2]), aiff([3, 4]), aiff([1, 2])];
    let i = 0;
    const found = await recordVoice(
      "Test.",
      async () => clips[i++ % 3] as Uint8Array,
      6,
    );
    expect(found).toEqual(
      [voiceFingerprint(aiff([1, 2])), voiceFingerprint(aiff([3, 4]))].sort(),
    );
  });
});

describe("parseVoiceReference", () => {
  const hash = "a".repeat(64);

  test("accepts a sentence with sha256 fingerprints", () => {
    expect(
      parseVoiceReference(
        JSON.stringify({ sentence: "Hi.", fingerprints: [hash] }),
      ),
    ).toEqual({ sentence: "Hi.", fingerprints: [hash] });
  });

  test("rejects a missing sentence or unusable fingerprints", () => {
    for (const bad of [
      { fingerprints: [hash] },
      { sentence: " ", fingerprints: [hash] },
      { sentence: "Hi." },
      { sentence: "Hi.", fingerprints: [] },
      { sentence: "Hi.", fingerprints: ["nope"] },
    ]) {
      expect(() => parseVoiceReference(JSON.stringify(bad))).toThrow(
        /voice reference/,
      );
    }
  });

  test("the committed reference is valid", () => {
    const reference = parseVoiceReference(
      readFileSync(
        join(import.meta.dirname, "..", "reels", "voice.json"),
        "utf8",
      ),
    );
    expect(reference.sentence.length).toBeGreaterThan(20);
  });
});
