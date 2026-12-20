import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { AuthCodeClaims } from "./index.ts";
import { checkCodeExchange, createSingleUseSet } from "./token.ts";

const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const REDIRECT = "http://localhost:5555/callback";

const code: AuthCodeClaims = {
  userId: "u1",
  email: "a@x.test",
  admin: true,
  clientId: "cid",
  redirectUri: REDIRECT,
  codeChallenge: challenge,
};
const req = {
  clientId: "cid",
  redirectUri: REDIRECT,
  codeVerifier: verifier,
};
const allowed = () => true;
const registered = [REDIRECT];

describe("checkCodeExchange", () => {
  test("accepts a fully bound request", () => {
    expect(checkCodeExchange(code, req, registered, allowed)).toBe(true);
  });
  test("PKCE binding: wrong verifier is rejected", () => {
    const other = "x".repeat(43);
    expect(
      checkCodeExchange(
        code,
        { ...req, codeVerifier: other },
        registered,
        allowed,
      ),
    ).toBe(false);
  });
  test("code binding: client_id must equal the code's", () => {
    expect(
      checkCodeExchange(
        code,
        { ...req, clientId: "other" },
        registered,
        allowed,
      ),
    ).toBe(false);
  });
  test("code binding: redirect_uri must equal the code's", () => {
    const uri = "http://localhost:6666/callback";
    expect(
      checkCodeExchange(
        code,
        { ...req, redirectUri: uri },
        [REDIRECT, uri],
        allowed,
      ),
    ).toBe(false);
  });
  test("redirect URI must be registered and on the allow list", () => {
    expect(checkCodeExchange(code, req, [], allowed)).toBe(false);
    expect(checkCodeExchange(code, req, registered, () => false)).toBe(false);
  });
  test("non-admin codes are rejected", () => {
    expect(
      checkCodeExchange({ ...code, admin: false }, req, registered, allowed),
    ).toBe(false);
  });
});

describe("createSingleUseSet", () => {
  test("second use is refused, entries are pruned at expiry", () => {
    let t = 1_000;
    const set = createSingleUseSet(() => t);
    expect(set.consume("code-a", 60_000)).toBe(true);
    expect(set.consume("code-a", 60_000)).toBe(false);
    expect(set.consume("code-b", 60_000)).toBe(true);
    expect(set.size()).toBe(2);
    t += 60_001;
    expect(set.consume("code-c", 60_000)).toBe(true);
    expect(set.size()).toBe(1);
  });
  test("does not retain the raw code", () => {
    const set = createSingleUseSet(() => 0);
    set.consume("secret-code", 1000);
    expect(JSON.stringify([...set.keys()])).not.toContain("secret-code");
  });
});
