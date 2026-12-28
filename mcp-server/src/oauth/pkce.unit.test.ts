import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { verifyPkceS256 } from "./pkce.ts";

const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = createHash("sha256").update(verifier).digest("base64url");

describe("verifyPkceS256", () => {
  test("RFC 7636 appendix B vector", () => {
    expect(
      verifyPkceS256(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"),
    ).toBe(true);
  });
  test("accepts matching, rejects mismatching", () => {
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256(`${verifier}x`, challenge)).toBe(false);
  });
  test("rejects padded, plain, empty and malformed values", () => {
    expect(verifyPkceS256(verifier, `${challenge}=`)).toBe(false);
    expect(verifyPkceS256(verifier, verifier)).toBe(false);
    expect(verifyPkceS256("", challenge)).toBe(false);
    expect(verifyPkceS256(verifier, "")).toBe(false);
    expect(verifyPkceS256("short", challenge)).toBe(false);
    expect(verifyPkceS256(`${verifier}!`, challenge)).toBe(false);
  });
});
