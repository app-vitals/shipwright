/**
 * PKCE (RFC 7636) S256 verification. Only S256 is supported; "plain" is never
 * accepted. Challenge is base64url without padding, compared in constant time.
 */
import { createHash, timingSafeEqual } from "node:crypto";

// RFC 7636 section 4.1: 43-128 unreserved characters.
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function verifyPkceS256(
  codeVerifier: string,
  codeChallenge: string,
): boolean {
  if (!VERIFIER_RE.test(codeVerifier) || !CHALLENGE_RE.test(codeChallenge)) {
    return false;
  }
  const computed = Buffer.from(
    createHash("sha256").update(codeVerifier).digest("base64url"),
  );
  const expected = Buffer.from(codeChallenge);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}
