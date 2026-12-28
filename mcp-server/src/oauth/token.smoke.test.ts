import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createApp } from "../index.ts";
import {
  ACCESS_TTL_SECONDS,
  type AuthCodeClaims,
  deriveSigningKey,
  REFRESH_TTL_SECONDS,
  SIGNING_KEY_VAR,
  signAuthCode,
  signClientId,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from "./index.ts";

const key = deriveSigningKey({ [SIGNING_KEY_VAR]: "fixture-".repeat(6) });
const PUBLIC = "https://mcp.example.com";
const AUDIENCE = `${PUBLIC}/mcp`;
const REDIRECT = "http://localhost:5555/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const clientId = signClientId(key, [REDIRECT]);
const T0 = Date.parse("2026-01-01T00:00:00Z");

const claims: AuthCodeClaims = {
  userId: "u1",
  email: "Admin@Example.test",
  admin: true,
  clientId,
  redirectUri: REDIRECT,
  codeChallenge: challenge,
};

function build(
  allow: string[] = ["admin@example.test"],
  fetchImpl?: typeof fetch,
) {
  let t = T0;
  const logs: string[] = [];
  const app = createApp({
    token: "svc",
    oauth: {
      publicUrl: PUBLIC,
      signingKey: key,
      adminAllowedEmails: allow,
      fetch: fetchImpl,
      now: () => t,
      log: (l: string) => logs.push(l),
    },
  });
  return { app, advance: (ms: number) => (t += ms), logs, now: () => t };
}

const post = (
  app: ReturnType<typeof build>["app"],
  form: Record<string, string>,
  type = "application/x-www-form-urlencoded",
) =>
  app.request("/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": type },
    body: new URLSearchParams(form).toString(),
  });

const codeForm = (code: string, o: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  code,
  redirect_uri: REDIRECT,
  client_id: clientId,
  code_verifier: verifier,
  ...o,
});

interface Body {
  error?: string;
  access_token: string;
  refresh_token: string;
  token_type?: string;
  expires_in?: number;
}
const json = async (res: Response) => (await res.json()) as Body;

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const b = await json(res);
  expect(b.error).toBe(error);
  return b;
}

describe("POST /mcp/oauth/token authorization_code", () => {
  test("issues a 1h access and 30d refresh token without bearer auth", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    const res = await post(app, codeForm(code));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const b = await json(res);
    expect(b.token_type).toBe("Bearer");
    expect(b.expires_in).toBe(ACCESS_TTL_SECONDS);
    const access = verifyAccessToken(key, b.access_token, AUDIENCE, { now });
    expect(access).toMatchObject({ userId: "u1", admin: true, aud: AUDIENCE });
    const refresh = verifyRefreshToken(key, b.refresh_token, AUDIENCE, { now });
    expect(refresh.userId).toBe("u1");
    const later = () => T0 + (REFRESH_TTL_SECONDS - 1) * 1000;
    expect(() =>
      verifyRefreshToken(key, b.refresh_token, AUDIENCE, { now: later }),
    ).not.toThrow();
    expect(() =>
      verifyAccessToken(key, b.access_token, AUDIENCE, {
        now: () => T0 + ACCESS_TTL_SECONDS * 1000,
      }),
    ).toThrow();
  });

  test("wrong code_verifier is invalid_grant and does not burn the code", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    await expectError(
      await post(app, codeForm(code, { code_verifier: "x".repeat(43) })),
      400,
      "invalid_grant",
    );
    expect((await post(app, codeForm(code))).status).toBe(200);
  });

  test("a reused code is rejected", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    expect((await post(app, codeForm(code))).status).toBe(200);
    await expectError(await post(app, codeForm(code)), 400, "invalid_grant");
  });

  test("an expired code is rejected (injected clock)", async () => {
    const { app, now, advance } = build();
    const code = signAuthCode(key, claims, { now });
    advance(60_000);
    await expectError(await post(app, codeForm(code)), 400, "invalid_grant");
  });

  test("a disallowed redirect URI is rejected", async () => {
    const { app, now } = build();
    const evil = "https://evil.example/cb";
    const evilClient = signClientId(key, [evil]);
    const code = signAuthCode(
      key,
      { ...claims, clientId: evilClient, redirectUri: evil },
      { now },
    );
    const b = await expectError(
      await post(
        app,
        codeForm(code, { client_id: evilClient, redirect_uri: evil }),
      ),
      400,
      "invalid_grant",
    );
    expect(JSON.stringify(b)).not.toContain("evil.example");
  });

  test("redirect_uri or client_id differing from the code is invalid_grant", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    const otherUri = "http://localhost:6000/callback";
    const otherClient = signClientId(key, [REDIRECT, otherUri]);
    await expectError(
      await post(
        app,
        codeForm(code, { redirect_uri: otherUri, client_id: otherClient }),
      ),
      400,
      "invalid_grant",
    );
    await expectError(
      await post(app, codeForm(code, { client_id: otherClient })),
      400,
      "invalid_grant",
    );
  });

  test("unknown client_id is invalid_client; garbage code is invalid_grant", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    await expectError(
      await post(app, codeForm(code, { client_id: "nope" })),
      400,
      "invalid_client",
    );
    await expectError(
      await post(app, codeForm("garbage")),
      400,
      "invalid_grant",
    );
  });

  test("missing parameters are invalid_request", async () => {
    const { app, now } = build();
    const code = signAuthCode(key, claims, { now });
    for (const drop of ["code", "redirect_uri", "client_id", "code_verifier"]) {
      const form: Record<string, string> = codeForm(code);
      delete form[drop];
      await expectError(await post(app, form), 400, "invalid_request");
    }
  });
});

describe("POST /mcp/oauth/token chat grant", () => {
  const EXTRA = "https://tools.example.com/oauth/callback";
  const appWith = (chatRedirectUris?: string[]) =>
    createApp({
      oauth: {
        publicUrl: PUBLIC,
        signingKey: key,
        extraRedirectUris: [EXTRA],
        ...(chatRedirectUris ? { chatRedirectUris } : {}),
        adminAllowedEmails: ["admin@example.test"],
        now: () => T0,
        log: () => {},
      },
    });
  const exchange = async (
    app: ReturnType<typeof createApp>,
    redirect: string,
    chat: boolean,
  ) => {
    const cid = signClientId(key, [redirect], { now: () => T0 });
    const code = signAuthCode(
      key,
      { ...claims, clientId: cid, redirectUri: redirect, chat },
      { now: () => T0 },
    );
    const res = await post(
      app,
      codeForm(code, { redirect_uri: redirect, client_id: cid }),
    );
    expect(res.status).toBe(200);
    const b = await json(res);
    return [
      verifyAccessToken(key, b.access_token, AUDIENCE, { now: () => T0 }).chat,
      verifyRefreshToken(key, b.refresh_token, AUDIENCE, { now: () => T0 })
        .chat,
    ];
  };

  test("a granted code for a chat-approved redirect issues granted tokens", async () => {
    expect(await exchange(appWith(), REDIRECT, true)).toEqual([true, true]);
  });

  test("a code without the grant issues tokens without it", async () => {
    expect(await exchange(appWith(), REDIRECT, false)).toEqual([false, false]);
  });

  test("an extra-redirect-only client never receives the grant, even from a granted code", async () => {
    expect(await exchange(appWith(), EXTRA, true)).toEqual([false, false]);
    expect(await exchange(appWith([EXTRA]), EXTRA, true)).toEqual([true, true]);
  });
});

describe("POST /mcp/oauth/token refresh_token", () => {
  const refreshFor = (email: string, now: () => number) =>
    signRefreshToken(
      key,
      { aud: AUDIENCE, sub: "u1", email, admin: true },
      { now },
    );
  const refreshForm = (r: string) => ({
    grant_type: "refresh_token",
    refresh_token: r,
  });

  test("allowlisted email in any letter case gets a new pair", async () => {
    const { app, now } = build();
    for (const email of ["admin@example.test", "ADMIN@Example.TEST"]) {
      const res = await post(app, refreshForm(refreshFor(email, now)));
      expect(res.status).toBe(200);
      const b = await json(res);
      expect(
        verifyAccessToken(key, b.access_token, AUDIENCE, { now }).userId,
      ).toBe("u1");
      expect(
        verifyRefreshToken(key, b.refresh_token, AUDIENCE, { now }).email,
      ).toBe(email);
    }
  });

  test("allowlist entries are trimmed and case-folded; empty entries dropped", async () => {
    const { app, now } = build([" Admin@Example.test ", "", "  "]);
    expect(
      (await post(app, refreshForm(refreshFor("admin@example.test", now))))
        .status,
    ).toBe(200);
  });

  test("an email not on the allow list is invalid_grant and leaks nothing", async () => {
    const { app, now } = build();
    const b = await expectError(
      await post(app, refreshForm(refreshFor("other@example.test", now))),
      400,
      "invalid_grant",
    );
    const text = JSON.stringify(b);
    expect(text).not.toContain("example.test");
  });

  test("empty allow list refuses everything", async () => {
    const { app, now } = build([]);
    await expectError(
      await post(app, refreshForm(refreshFor("admin@example.test", now))),
      400,
      "invalid_grant",
    );
  });

  test("wrong audience, access token and garbage are invalid_grant", async () => {
    const { app, now } = build();
    const wrongAud = signRefreshToken(
      key,
      {
        aud: "https://other/mcp",
        sub: "u1",
        email: "admin@example.test",
        admin: true,
      },
      { now },
    );
    await expectError(
      await post(app, refreshForm(wrongAud)),
      400,
      "invalid_grant",
    );
    await expectError(
      await post(app, refreshForm("garbage")),
      400,
      "invalid_grant",
    );
  });

  test("a valid client_id on refresh is accepted", async () => {
    const { app, now } = build();
    const res = await post(app, {
      ...refreshForm(refreshFor("admin@example.test", now)),
      client_id: signClientId(key, [REDIRECT]),
    });
    expect(res.status).toBe(200);
    const b = await json(res);
    expect(
      verifyAccessToken(key, b.access_token, AUDIENCE, { now }).userId,
    ).toBe("u1");
  });

  test("an unknown client_id on refresh is invalid_client", async () => {
    const { app, now } = build();
    await expectError(
      await post(app, {
        ...refreshForm(refreshFor("admin@example.test", now)),
        client_id: "nope",
      }),
      400,
      "invalid_client",
    );
  });

  test("expired refresh token is invalid_grant", async () => {
    const { app, now, advance } = build();
    const r = refreshFor("admin@example.test", now);
    advance(REFRESH_TTL_SECONDS * 1000);
    await expectError(await post(app, refreshForm(r)), 400, "invalid_grant");
  });

  test("logs carry the user id only", async () => {
    const { app, now, logs } = build();
    const r = refreshFor("admin@example.test", now);
    const res = await post(app, refreshForm(r));
    const b = await json(res);
    const all = logs.join("\n");
    expect(all).toContain("user=u1");
    for (const secret of ["example.test", r, b.access_token, b.refresh_token]) {
      expect(all).not.toContain(secret);
    }
  });

  test("makes no upstream calls", async () => {
    // A counting stub injected through createApp's OAuth fetch seam (no
    // globalThis.fetch override): neither grant may call it.
    let calls = 0;
    const countingFetch = (() => {
      calls++;
      throw new Error("no network");
    }) as unknown as typeof fetch;
    const { app, now } = build(undefined, countingFetch);
    const code = signAuthCode(key, claims, { now });
    expect((await post(app, codeForm(code))).status).toBe(200);
    expect(
      (await post(app, refreshForm(refreshFor("admin@example.test", now))))
        .status,
    ).toBe(200);
    expect(calls).toBe(0);
  });
});

describe("POST /mcp/oauth/token request shape", () => {
  test("unsupported and missing grant_type", async () => {
    const { app } = build();
    await expectError(
      await post(app, { grant_type: "password" }),
      400,
      "unsupported_grant_type",
    );
    await expectError(await post(app, {}), 400, "invalid_request");
  });

  test("non-form content type is invalid_request", async () => {
    const { app } = build();
    const res = await app.request("/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token" }),
    });
    await expectError(res, 400, "invalid_request");
  });

  test("repeated parameters are invalid_request", async () => {
    const { app } = build();
    const res = await app.request("/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&grant_type=authorization_code",
    });
    await expectError(res, 400, "invalid_request");
  });

  test("answers 503 when OAuth is not configured", async () => {
    const app = createApp({ token: "svc" });
    const res = await app.request("/mcp/oauth/token", { method: "POST" });
    expect(res.status).toBe(503);
  });
});
