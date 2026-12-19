import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  deriveSigningKey,
  OAuthError,
  SIGNING_KEY_VAR,
  signAccessToken,
  signClientId,
  signRefreshToken,
  signResumeCookie,
  verifyAccessToken,
  verifyClientId,
  verifyRefreshToken,
  verifyResumeCookie,
} from "./index.ts";

const SECRET = "fixture-".repeat(6); // built at runtime so secret scanners see no literal
const AUD = "https://mcp.example.com/mcp";
const T0 = 1_700_000_000_000;
const key = deriveSigningKey({ [SIGNING_KEY_VAR]: SECRET });
const claims = { aud: AUD, sub: "user-1", email: "a@example.com", admin: true };

function b64u(s: string | Buffer): string {
  return Buffer.from(s).toString("base64url");
}
function forge(header: object, payload: object, k: Buffer | string): string {
  const head = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  return `${head}.${createHmac("sha256", k).update(head).digest("base64url")}`;
}
function rejects(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(OAuthError);
    return (e as Error).message;
  }
  throw new Error("expected rejection");
}

describe("deriveSigningKey", () => {
  test("is deterministic and 32 bytes", () => {
    expect(key.length).toBe(32);
    expect(deriveSigningKey({ [SIGNING_KEY_VAR]: SECRET })).toEqual(key);
  });
  test("is not the raw secret and differs per secret", () => {
    expect(key.toString()).not.toContain(SECRET);
    expect(deriveSigningKey({ [SIGNING_KEY_VAR]: `${SECRET}x` })).not.toEqual(
      key,
    );
  });
  test("ignores SHIPWRIGHT_SESSION_SECRET", () => {
    const k = deriveSigningKey({
      [SIGNING_KEY_VAR]: SECRET,
      SHIPWRIGHT_SESSION_SECRET: "other-other-other-other-other-other",
    });
    expect(k).toEqual(key);
  });
  test("missing or short key names the variable, never the value", () => {
    expect(rejects(() => deriveSigningKey({}))).toContain(SIGNING_KEY_VAR);
    const msg = rejects(() => deriveSigningKey({ [SIGNING_KEY_VAR]: "short" }));
    expect(msg).toContain(SIGNING_KEY_VAR);
    expect(msg).not.toContain('short"');
    expect(msg).not.toMatch(/=\s*short/);
  });
});

describe("access and refresh tokens", () => {
  test("round-trip claims", () => {
    const t = signAccessToken(key, claims, { now: () => T0 });
    expect(verifyAccessToken(key, t, AUD, { now: () => T0 + 1000 })).toEqual({
      userId: "user-1",
      email: "a@example.com",
      admin: true,
      aud: AUD,
    });
    const r = signRefreshToken(key, claims, { now: () => T0 });
    expect(
      verifyRefreshToken(key, r, AUD, { now: () => T0 + 1000 }).userId,
    ).toBe("user-1");
  });
  test("rejects another audience", () => {
    const t = signAccessToken(key, { ...claims, aud: "https://other/mcp" });
    rejects(() => verifyAccessToken(key, t, AUD));
  });
  test("rejects expired", () => {
    const t = signAccessToken(key, claims, { now: () => T0, ttlSeconds: 60 });
    verifyAccessToken(key, t, AUD, { now: () => T0 + 59_000 });
    rejects(() => verifyAccessToken(key, t, AUD, { now: () => T0 + 60_000 }));
  });
  test("rejects tampered payload and signature", () => {
    const t = signAccessToken(key, claims, { now: () => T0 });
    const [h, p, s] = t.split(".") as [string, string, string];
    const evil = b64u(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p, "base64url").toString()),
        admin: false,
      }),
    );
    rejects(() =>
      verifyAccessToken(key, `${h}.${evil}.${s}`, AUD, { now: () => T0 }),
    );
    rejects(() =>
      verifyAccessToken(key, `${h}.${p}.${s.slice(1)}A`, AUD, {
        now: () => T0,
      }),
    );
    rejects(() => verifyAccessToken(key, "garbage", AUD));
  });
  test("refresh cannot be used as access and vice versa", () => {
    const a = signAccessToken(key, claims);
    const r = signRefreshToken(key, claims);
    rejects(() => verifyAccessToken(key, r, AUD));
    rejects(() => verifyRefreshToken(key, a, AUD));
  });
  test("pins HS256: rejects none and other algs", () => {
    const payload = {
      aud: AUD,
      sub: "u",
      email: "e",
      admin: true,
      tt: "access",
      iat: T0 / 1000,
      exp: T0 / 1000 + 600,
    };
    const opts = { now: () => T0 };
    rejects(() =>
      verifyAccessToken(
        key,
        `${b64u('{"alg":"none","typ":"JWT"}')}.${b64u(JSON.stringify(payload))}.`,
        AUD,
        opts,
      ),
    );
    rejects(() =>
      verifyAccessToken(
        key,
        forge({ alg: "HS512", typ: "JWT" }, payload, key),
        AUD,
        opts,
      ),
    );
    // sanity: same forge with HS256 and the right key is accepted
    verifyAccessToken(
      key,
      forge({ alg: "HS256", typ: "JWT" }, payload, key),
      AUD,
      opts,
    );
  });
  test("rejects an admin session cookie JWT used as a bearer", () => {
    const adminKey = Buffer.from(SECRET); // different key than the HKDF-derived one
    const cookie = forge(
      { alg: "HS256", typ: "JWT" },
      {
        sub: "admin-1",
        email: "a@example.com",
        admin: true,
        aud: AUD,
        tt: "access",
        exp: T0 / 1000 + 600,
      },
      adminKey,
    );
    rejects(() => verifyAccessToken(key, cookie, AUD, { now: () => T0 }));
    const shapeless = forge(
      { alg: "HS256", typ: "JWT" },
      { sub: "admin-1", role: "admin" },
      key,
    );
    rejects(() => verifyAccessToken(key, shapeless, AUD, { now: () => T0 }));
  });
  test("errors never contain email or token text", () => {
    const t = signAccessToken(key, claims, { now: () => T0, ttlSeconds: 1 });
    const msg = rejects(() =>
      verifyAccessToken(key, t, AUD, { now: () => T0 + 5000 }),
    );
    expect(msg).not.toContain("a@example.com");
    expect(msg).not.toContain(t);
  });
});

describe("client_id", () => {
  const uris = ["https://claude.ai/api/mcp/auth_callback"];
  test("round-trips redirect URIs", () => {
    const id = signClientId(key, uris, { now: () => T0 });
    expect(verifyClientId(key, id, { now: () => T0 + 1000 })).toEqual({
      redirectUris: uris,
    });
  });
  test("rejects tampered and expired", () => {
    const id = signClientId(key, uris, { now: () => T0, ttlSeconds: 10 });
    const [h, p, s] = id.split(".") as [string, string, string];
    const forged = b64u(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p, "base64url").toString()),
        uris: ["https://evil/cb"],
      }),
    );
    rejects(() =>
      verifyClientId(key, `${h}.${forged}.${s}`, { now: () => T0 }),
    );
    rejects(() => verifyClientId(key, id, { now: () => T0 + 10_000 }));
  });
  test("is not accepted as a bearer token", () => {
    rejects(() => verifyAccessToken(key, signClientId(key, uris), AUD));
  });
});

describe("resume cookie", () => {
  const data = { requestId: "abc", state: "xyz" };
  test("round-trips", () => {
    const c = signResumeCookie(key, data, { now: () => T0 });
    expect(verifyResumeCookie(key, c, { now: () => T0 + 1000 })).toEqual(data);
  });
  test("rejects tampered and expired", () => {
    const c = signResumeCookie(key, data, { now: () => T0, ttlSeconds: 30 });
    rejects(() =>
      verifyResumeCookie(key, `${c.slice(0, -2)}AA`, { now: () => T0 }),
    );
    rejects(() => verifyResumeCookie(key, c, { now: () => T0 + 30_000 }));
  });
});
