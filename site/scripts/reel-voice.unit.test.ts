import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Download,
  ensureVoiceFiles,
  parseVoiceConfig,
  sha256OfFile,
  type VoiceConfig,
  voiceIdentity,
} from "./reel-voice";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const config = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    engine: "kokoro-onnx",
    voice: "af_test",
    lang: "en-us",
    speed: 1,
    model: {
      url: "https://example.test/files/model.onnx",
      sha256: sha("model"),
    },
    voices: {
      url: "https://example.test/files/voices.bin",
      sha256: sha("voices"),
    },
    ...over,
  });

describe("parseVoiceConfig", () => {
  test("accepts a complete config and drops unknown keys", () => {
    const parsed = parseVoiceConfig(config({ $comment: "notes" }));
    expect(parsed.voice).toBe("af_test");
    expect(parsed.model.sha256).toBe(sha("model"));
    expect(Object.keys(parsed).sort()).toEqual([
      "engine",
      "lang",
      "model",
      "speed",
      "voice",
      "voices",
    ]);
  });

  test("rejects each malformed field by name", () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ engine: "say" }, /engine/],
      [{ voice: "Sarah!" }, /voice/],
      [{ lang: "english" }, /lang/],
      [{ speed: 5 }, /speed/],
      [{ speed: "1" }, /speed/],
      [
        { model: { url: "http://example.test/m.onnx", sha256: sha("m") } },
        /model\.url/,
      ],
      [{ model: { url: "not a url", sha256: sha("m") } }, /model\.url/],
      [
        { voices: { url: "https://example.test/v.bin", sha256: "abc" } },
        /voices\.sha256/,
      ],
      [{ voices: undefined }, /voices\.url/],
    ];
    for (const [over, message] of bad) {
      expect(() => parseVoiceConfig(config(over))).toThrow(message);
    }
  });

  test("the committed voice config is valid", () => {
    const committed = parseVoiceConfig(
      readFileSync(
        join(import.meta.dirname, "..", "reels", "voice.json"),
        "utf8",
      ),
    );
    expect(committed.engine).toBe("kokoro-onnx");
  });
});

describe("voiceIdentity", () => {
  const base = parseVoiceConfig(config());

  test("is the same for the same settings and files", () => {
    expect(voiceIdentity(parseVoiceConfig(config({ $comment: "x" })))).toBe(
      voiceIdentity(base),
    );
  });

  test("changes when anything that affects the sound changes", () => {
    const variants: VoiceConfig[] = [
      { ...base, voice: "af_other" },
      { ...base, lang: "en-gb" },
      { ...base, speed: 1.2 },
      { ...base, model: { ...base.model, sha256: sha("new model") } },
      { ...base, voices: { ...base.voices, sha256: sha("new voices") } },
    ];
    for (const variant of variants) {
      expect(voiceIdentity(variant)).not.toBe(voiceIdentity(base));
    }
  });
});

describe("ensureVoiceFiles", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reel-voice-test-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const parsed = parseVoiceConfig(config());
  const serving =
    (bodies: Record<string, string>, calls: string[]): Download =>
    async (url, dest) => {
      calls.push(url);
      const body = bodies[url];
      if (body === undefined) throw new Error(`no such file: ${url}`);
      writeFileSync(dest, body);
    };
  const good = { [parsed.model.url]: "model", [parsed.voices.url]: "voices" };

  test("downloads both files once and reuses them afterwards", async () => {
    const calls: string[] = [];
    const files = await ensureVoiceFiles(parsed, dir, serving(good, calls));
    expect(files).toEqual({
      model: join(dir, "model.onnx"),
      voices: join(dir, "voices.bin"),
    });
    expect(await sha256OfFile(files.model)).toBe(sha("model"));
    expect(calls).toEqual([parsed.model.url, parsed.voices.url]);
    await ensureVoiceFiles(parsed, dir, serving(good, calls));
    expect(calls.length).toBe(2);
  });

  test("replaces a cached file whose checksum is wrong", async () => {
    writeFileSync(join(dir, "model.onnx"), "tampered");
    const calls: string[] = [];
    const files = await ensureVoiceFiles(parsed, dir, serving(good, calls));
    expect(readFileSync(files.model, "utf8")).toBe("model");
    expect(calls).toContain(parsed.model.url);
  });

  test("keeps nothing when a download does not match its checksum", async () => {
    const wrong = { ...good, [parsed.model.url]: "something else" };
    await expect(
      ensureVoiceFiles(parsed, dir, serving(wrong, [])),
    ).rejects.toThrow(/model\.onnx has sha256/);
    expect(existsSync(join(dir, "model.onnx"))).toBe(false);
    expect(existsSync(join(dir, "model.onnx.download"))).toBe(false);
  });

  test("passes a failed download on", async () => {
    await expect(
      ensureVoiceFiles(parsed, dir, serving({}, [])),
    ).rejects.toThrow(/no such file/);
  });
});
