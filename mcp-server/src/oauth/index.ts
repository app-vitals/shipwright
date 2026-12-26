/**
 * mcp-server/src/oauth — OAuth signing primitives for the read-only MCP server.
 *
 * FIRST STEP for anyone changing this module: re-read Claude's current
 * connector authentication documentation
 *   https://claude.com/docs/connectors/building/authentication
 *   https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
 * Recorded from those sources (the authentication page was re-read in full
 * on 2026-12-25 for the chat grant; re-verify before the next change):
 *   - Hosted Claude apps use one fixed callback URL:
 *       https://claude.ai/api/mcp/auth_callback
 *   - Claude Code uses a loopback (localhost) redirect URI with an ephemeral
 *     port, e.g. http://localhost:<port>/callback or http://127.0.0.1:<port>/...
 *   - Server must provide: RFC 9728 protected-resource metadata
 *     (/.well-known/oauth-protected-resource, naming the authorization server),
 *     RFC 8414 authorization-server metadata
 *     (/.well-known/oauth-authorization-server), RFC 7591 dynamic client
 *     registration (here: stateless signed client_id carrying redirect URIs),
 *     and PKCE with code_challenge_method=S256 only.
 *   - The consent screen shows the redirect URI's hostname clearly; a refresh
 *     token that is no longer valid answers `invalid_grant`.
 *   - Scopes are optional (only requested when advertised); this server
 *     advertises none, so the chat grant is a signed claim, not a scope.
 *
 * Security properties:
 *   - Signing key is HKDF-derived from SHIPWRIGHT_MCP_SERVER_SIGNING_KEY with a
 *     label unique to this server. It never reads or derives from
 *     SHIPWRIGHT_SESSION_SECRET, so a compromised MCP server cannot mint an
 *     admin session.
 *   - Every token carries a type claim (`tt`); access, refresh, client_id and
 *     resume cookie are mutually non-substitutable. Access/refresh also bind
 *     the audience (the public MCP URL).
 *   - Access/refresh tokens and codes carry an optional chat grant (`chat`).
 *     A token without the claim (every token issued before the grant existed)
 *     parses as chat: false; a non-boolean claim is rejected.
 *   - Nothing here logs; errors are fixed strings with no email or token text.
 */
import { hkdfSync } from "node:crypto";
import { type ClockOptions, OAuthError, signJwt, verifyJwt } from "./jwt.ts";

export { type ClockOptions, OAuthError } from "./jwt.ts";
export { verifyPkceS256 } from "./pkce.ts";

export const SIGNING_KEY_VAR = "SHIPWRIGHT_MCP_SERVER_SIGNING_KEY";
export const HKDF_LABEL = "shipwright-mcp-server/oauth/v1";
export const MIN_SECRET_LENGTH = 32;

export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
export const CLIENT_ID_TTL_SECONDS = 365 * 24 * 60 * 60;
export const RESUME_COOKIE_TTL_SECONDS = 10 * 60;
export const AUTH_CODE_TTL_SECONDS = 60;

export function deriveSigningKey(
  env: Record<string, string | undefined>,
): Buffer {
  const secret = env[SIGNING_KEY_VAR];
  if (!secret) throw new OAuthError(`${SIGNING_KEY_VAR} must be set.`);
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new OAuthError(
      `${SIGNING_KEY_VAR} must be at least ${MIN_SECRET_LENGTH} characters.`,
    );
  }
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(secret), Buffer.alloc(0), HKDF_LABEL, 32),
  );
}

export interface TokenClaims {
  /** Audience: the public MCP URL. */
  aud: string;
  /** User id. */
  sub: string;
  email: string;
  admin: boolean;
  /**
   * Chat grant: set only when the consent page said the connection can send
   * messages to agents as the person and they approved. Absent means none.
   */
  chat?: boolean;
}

export interface VerifiedTokenClaims {
  aud: string;
  userId: string;
  email: string;
  admin: boolean;
  /** False for every token issued without the grant, including old ones. */
  chat: boolean;
}

/** Parse the optional chat claim: absent is no grant, non-boolean is invalid. */
export function parseChatClaim(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new OAuthError("invalid token");
  return value;
}

export interface TtlOptions extends ClockOptions {
  ttlSeconds?: number;
}

type TokenType = "access" | "refresh" | "client" | "resume" | "code";

function sign(
  key: Buffer,
  tt: TokenType,
  body: Record<string, unknown>,
  defaultTtl: number,
  opts: TtlOptions,
): string {
  const iat = Math.floor((opts.now ?? Date.now)() / 1000);
  return signJwt(key, {
    ...body,
    tt,
    iat,
    exp: iat + (opts.ttlSeconds ?? defaultTtl),
  });
}

function verify(
  key: Buffer,
  token: string,
  tt: TokenType,
  opts: ClockOptions,
): Record<string, unknown> {
  const payload = verifyJwt(key, token, opts.now);
  if (payload.tt !== tt) throw new OAuthError("invalid token");
  return payload;
}

function signUserToken(
  tt: "access" | "refresh",
  ttl: number,
  key: Buffer,
  c: TokenClaims,
  opts: TtlOptions,
): string {
  return sign(
    key,
    tt,
    {
      aud: c.aud,
      sub: c.sub,
      email: c.email,
      admin: c.admin,
      chat: c.chat === true,
    },
    ttl,
    opts,
  );
}

function verifyUserToken(
  tt: "access" | "refresh",
  key: Buffer,
  token: string,
  audience: string,
  opts: ClockOptions,
): VerifiedTokenClaims {
  const p = verify(key, token, tt, opts);
  if (
    p.aud !== audience ||
    typeof p.sub !== "string" ||
    !p.sub ||
    typeof p.email !== "string" ||
    typeof p.admin !== "boolean"
  ) {
    throw new OAuthError("invalid token");
  }
  return {
    aud: p.aud,
    userId: p.sub,
    email: p.email,
    admin: p.admin,
    chat: parseChatClaim(p.chat),
  };
}

export const signAccessToken = (
  key: Buffer,
  claims: TokenClaims,
  opts: TtlOptions = {},
) => signUserToken("access", ACCESS_TTL_SECONDS, key, claims, opts);

export const signRefreshToken = (
  key: Buffer,
  claims: TokenClaims,
  opts: TtlOptions = {},
) => signUserToken("refresh", REFRESH_TTL_SECONDS, key, claims, opts);

export const verifyAccessToken = (
  key: Buffer,
  token: string,
  audience: string,
  opts: ClockOptions = {},
) => verifyUserToken("access", key, token, audience, opts);

export const verifyRefreshToken = (
  key: Buffer,
  token: string,
  audience: string,
  opts: ClockOptions = {},
) => verifyUserToken("refresh", key, token, audience, opts);

/** Stateless client_id carrying the registered redirect URIs. */
export function signClientId(
  key: Buffer,
  redirectUris: string[],
  opts: TtlOptions = {},
): string {
  return sign(
    key,
    "client",
    { uris: redirectUris },
    CLIENT_ID_TTL_SECONDS,
    opts,
  );
}

export function verifyClientId(
  key: Buffer,
  clientId: string,
  opts: ClockOptions = {},
): { redirectUris: string[] } {
  const p = verify(key, clientId, "client", opts);
  if (
    !Array.isArray(p.uris) ||
    p.uris.length === 0 ||
    !p.uris.every((u) => typeof u === "string")
  ) {
    throw new OAuthError("invalid token");
  }
  return { redirectUris: p.uris as string[] };
}

/** Short-lived cookie that lets the user resume an authorize request after login. */
export function signResumeCookie(
  key: Buffer,
  data: Record<string, string>,
  opts: TtlOptions = {},
): string {
  return sign(key, "resume", { data }, RESUME_COOKIE_TTL_SECONDS, opts);
}

export function verifyResumeCookie(
  key: Buffer,
  cookie: string,
  opts: ClockOptions = {},
): Record<string, string> {
  const p = verify(key, cookie, "resume", opts);
  if (typeof p.data !== "object" || p.data === null) {
    throw new OAuthError("invalid token");
  }
  return p.data as Record<string, string>;
}

export interface AuthCodeClaims {
  userId: string;
  email: string;
  admin: boolean;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  /** Chat grant approved on the consent page; absent means none. */
  chat?: boolean;
}

/** Stateless 60-second authorization code bound to PKCE challenge, client and redirect URI. */
export function signAuthCode(
  key: Buffer,
  c: AuthCodeClaims,
  opts: TtlOptions = {},
): string {
  return sign(
    key,
    "code",
    {
      sub: c.userId,
      email: c.email,
      admin: c.admin,
      cid: c.clientId,
      ru: c.redirectUri,
      cc: c.codeChallenge,
      chat: c.chat === true,
    },
    AUTH_CODE_TTL_SECONDS,
    opts,
  );
}

export function verifyAuthCode(
  key: Buffer,
  code: string,
  opts: ClockOptions = {},
): AuthCodeClaims {
  const p = verify(key, code, "code", opts);
  if (
    typeof p.sub !== "string" ||
    !p.sub ||
    typeof p.email !== "string" ||
    typeof p.admin !== "boolean" ||
    typeof p.cid !== "string" ||
    typeof p.ru !== "string" ||
    typeof p.cc !== "string"
  ) {
    throw new OAuthError("invalid token");
  }
  return {
    userId: p.sub,
    email: p.email,
    admin: p.admin,
    clientId: p.cid,
    redirectUri: p.ru,
    codeChallenge: p.cc,
    chat: parseChatClaim(p.chat),
  };
}
