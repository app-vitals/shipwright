import { describe, expect, test } from "bun:test";
import { contentHash } from "./hash.ts";
import { bytes } from "./test-cases.ts";

const file = (name: string, text: string) => ({ name, bytes: bytes(text) });
const a = file("a.json", "one");
const b = file("b.json", "two");

describe("contentHash", () => {
  test("is a sha256 that does not depend on listing order", () => {
    expect(contentHash([a, b])).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contentHash([b, a])).toBe(contentHash([a, b]));
  });

  test.each([
    ["a changed byte", [a, file("b.json", "twp")]],
    ["an added file", [a, b, file("c.json", "")]],
    ["a removed file", [a]],
    ["a renamed file", [a, file("c.json", "two")]],
  ])("changes with %s", (_what, files) => {
    expect(contentHash(files)).not.toBe(contentHash([a, b]));
  });

  test("frames names and contents unambiguously", () => {
    expect(contentHash([file("ab", "c")])).not.toBe(
      contentHash([file("a", "bc")]),
    );
    expect(contentHash([file("a", "1:b0:")])).not.toBe(
      contentHash([file("a", ""), file("b", "")]),
    );
  });
});
