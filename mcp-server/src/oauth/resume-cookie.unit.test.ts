import { describe, expect, test } from "bun:test";
import {
  deriveSigningKey,
  RESUME_COOKIE_TTL_SECONDS,
  SIGNING_KEY_VAR,
  signAuthCode,
  signResumeCookie,
  verifyAuthCode,
  verifyResumeCookie,
} from "./index.ts";

const key = deriveSigningKey({ [SIGNING_KEY_VAR]: "fixture-".repeat(6) });
const other = deriveSigningKey({ [SIGNING_KEY_VAR]: "different".repeat(6) });
const data = {
  client_id: "c",
  redirect_uri: "http://localhost:1/callback",
  state: "s",
  code_challenge: "x",
};
const t0 = 1_800_000_000_000;

describe("resume cookie parking", () => {
  test("round-trips the parked request", () => {
    const c = signResumeCookie(key, data, { now: () => t0 });
    expect(verifyResumeCookie(key, c, { now: () => t0 + 1000 })).toEqual(data);
  });
  test("expires after its TTL", () => {
    const c = signResumeCookie(key, data, { now: () => t0 });
    expect(() =>
      verifyResumeCookie(key, c, {
        now: () => t0 + (RESUME_COOKIE_TTL_SECONDS + 1) * 1000,
      }),
    ).toThrow();
  });
  test("rejects tampering and a foreign key", () => {
    const c = signResumeCookie(key, data);
    expect(() => verifyResumeCookie(key, `${c}x`)).toThrow();
    expect(() => verifyResumeCookie(other, c)).toThrow();
  });
});

describe("authorization code", () => {
  const claims = {
    userId: "u",
    email: "e@x.test",
    admin: true,
    clientId: "c",
    redirectUri: "r",
    codeChallenge: "cc",
  };
  test("is not interchangeable with a resume cookie", () => {
    expect(() => verifyAuthCode(key, signResumeCookie(key, data))).toThrow();
    expect(() => verifyResumeCookie(key, signAuthCode(key, claims))).toThrow();
  });
  test("lives 60 seconds", () => {
    const c = signAuthCode(key, claims, { now: () => t0 });
    expect(verifyAuthCode(key, c, { now: () => t0 + 59_000 }).userId).toBe("u");
    expect(() => verifyAuthCode(key, c, { now: () => t0 + 60_000 })).toThrow();
  });
});
