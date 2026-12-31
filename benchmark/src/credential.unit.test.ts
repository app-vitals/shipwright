import { describe, expect, it } from "bun:test";
import { readCredential, redactor } from "./credential.ts";

const TOKEN = "made-up-token";
const KEY = "made-up-key";

describe("readCredential", () => {
  it("takes the benchmark's OAuth token, and then nothing else", () => {
    expect(
      readCredential({
        SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: TOKEN,
        ANTHROPIC_API_KEY: KEY,
      }),
    ).toEqual({ oauthToken: TOKEN });
  });

  it("falls back to the API key when the token is unset or blank", () => {
    for (const token of [undefined, "", " \n"])
      expect(
        readCredential({
          SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: token,
          ANTHROPIC_API_KEY: `${KEY}\n`,
        }),
      ).toEqual({ apiKey: KEY });
  });

  it("names both variables when neither is set, and ignores the operator's own sign-in", () => {
    const read = () => readCredential({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(read).toThrow("SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN");
    expect(read).toThrow("ANTHROPIC_API_KEY");
    expect(read).not.toThrow(TOKEN);
  });
});

describe("redactor", () => {
  // Holds the characters JSON has to escape, and some a regex gives meaning to.
  const secret = 'made/up+"key\\.$1';
  const redact = redactor({ apiKey: secret });

  it("removes the value as it is", () => {
    expect(redact(`a ${secret} b ${secret}`)).toBe(
      "a [credential] b [credential]",
    );
  });

  it("removes it from JSON text, at any depth of quoting", () => {
    let text = secret;
    for (let depth = 0; depth < 3; depth++) {
      text = JSON.stringify({ text });
      expect(redact(text)).toContain("[credential]");
      expect(redact(text)).not.toContain("made");
    }
    expect(redact("made\\/up+\\u0022key\\\\.$1")).toBe("[credential]");
    expect(redact('\\u006Dade\\u002fup+\\"key\\\\.$1')).toBe("[credential]");
  });

  it("leaves other text alone", () => {
    expect(redact('{"a":"made-up"}\\n')).toBe('{"a":"made-up"}\\n');
  });
});
