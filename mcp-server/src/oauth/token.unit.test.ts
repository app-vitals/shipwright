import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type AuthCodeClaims,
  deriveSigningKey,
  SIGNING_KEY_VAR,
  signAccessToken,
  signAuthCode,
  signRefreshToken,
  verifyAccessToken,
  verifyAuthCode,
  verifyRefreshToken,
} from "./index.ts";
import { signJwt } from "./jwt.ts";
import {
  checkCodeExchange,
  createSingleUseSet,
  memberMayHold,
  membershipFromMe,
} from "./token.ts";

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
  test("a non-admin code passes only when a member may hold it, with every other binding intact", () => {
    const member = { ...code, admin: false, chat: true };
    expect(checkCodeExchange(member, req, registered, allowed, false)).toBe(
      false,
    );
    expect(checkCodeExchange(member, req, registered, allowed, true)).toBe(
      true,
    );
    expect(
      checkCodeExchange(
        member,
        { ...req, codeVerifier: "x".repeat(43) },
        registered,
        allowed,
        true,
      ),
    ).toBe(false);
    expect(checkCodeExchange(member, req, [], allowed, true)).toBe(false);
  });
});

describe("memberMayHold", () => {
  const all = {
    memberSignIn: true,
    chatEnabled: true,
    chat: true,
    chatApproved: true,
  };
  test("only with the setting on, chat configured, the grant and a chat-approved redirect", () => {
    expect(memberMayHold(all)).toBe(true);
    for (const k of Object.keys(all) as (keyof typeof all)[]) {
      expect(memberMayHold({ ...all, [k]: false })).toBe(false);
    }
  });
  test("is off by default (fail closed)", () => {
    expect(memberMayHold({ chat: true, chatApproved: true })).toBe(false);
  });
});

describe("membershipFromMe", () => {
  const me = (o: Record<string, unknown> = {}) => ({
    userId: "u2",
    email: "m@x.test",
    isPlatformAdmin: false,
    accounts: [{ id: "a1", name: "Acme" }],
    ...o,
  });
  test("a 200 for the same user with accounts is a member", () => {
    expect(membershipFromMe(200, me(), "u2")).toBe("member");
  });
  test("404 or an empty account list is not a member", () => {
    expect(membershipFromMe(404, { error: "Unknown user" }, "u2")).toBe(
      "not_member",
    );
    expect(membershipFromMe(200, me({ accounts: [] }), "u2")).toBe(
      "not_member",
    );
  });
  test("a response that ignored the user id is unavailable, never a member", () => {
    // What metrics answers an API key without ?userId=: no identity, ALL accounts.
    expect(membershipFromMe(200, me({ userId: null, email: null }), "u2")).toBe(
      "unavailable",
    );
    expect(membershipFromMe(200, me({ userId: "u3" }), "u2")).toBe(
      "unavailable",
    );
  });
  test("other statuses and malformed bodies are unavailable", () => {
    for (const status of [201, 204, 301, 302, 400, 401, 403, 429, 500, 503]) {
      expect(membershipFromMe(status, me(), "u2")).toBe("unavailable");
    }
    for (const body of [
      null,
      "text",
      [],
      me({ accounts: "a1" }),
      me({ accounts: undefined }),
      me({ accounts: null }),
    ]) {
      expect(membershipFromMe(200, body, "u2")).toBe("unavailable");
    }
  });
});

describe("member claims", () => {
  const key = deriveSigningKey({
    [SIGNING_KEY_VAR]: "unit-fixture-".repeat(4),
  });
  const AUD = "https://mcp.example.com/mcp";
  const claims = {
    aud: AUD,
    sub: "u2",
    email: "m@x.test",
    admin: false,
    chat: true,
  };
  test("access and refresh tokens carry the real admin: false", () => {
    expect(verifyAccessToken(key, signAccessToken(key, claims), AUD)).toEqual({
      aud: AUD,
      userId: "u2",
      email: "m@x.test",
      admin: false,
      chat: true,
    });
    expect(
      verifyRefreshToken(key, signRefreshToken(key, claims), AUD).admin,
    ).toBe(false);
  });
  test("a code carries the real admin: false", () => {
    const c = signAuthCode(key, { ...code, admin: false, chat: true });
    expect(verifyAuthCode(key, c)).toMatchObject({ admin: false, chat: true });
  });
  test("a token whose admin claim is not a boolean is rejected", () => {
    const iat = Math.floor(Date.now() / 1000);
    for (const admin of [undefined, "false", 0, null]) {
      const t = signJwt(key, {
        aud: AUD,
        sub: "u2",
        email: "m@x.test",
        admin,
        tt: "access",
        iat,
        exp: iat + 60,
      });
      expect(() => verifyAccessToken(key, t, AUD)).toThrow();
    }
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
