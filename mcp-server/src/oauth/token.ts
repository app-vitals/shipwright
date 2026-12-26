/**
 * OAuth token endpoint (RFC 6749 section 3.2), `POST /mcp/oauth/token`,
 * application/x-www-form-urlencoded. Public client (auth method "none").
 *
 *   authorization_code  verify the signed 60-second code, bind it to the
 *                       request's client_id and redirect_uri, verify PKCE S256,
 *                       re-check the redirect URI, burn the code, issue a
 *                       1-hour access token and a 30-day refresh token. The
 *                       chat grant is kept only when the code carries it and
 *                       the redirect URI is still chat-approved. A code for a
 *                       non-admin (account owner or member) is accepted only
 *                       when member sign-in is on, chat is configured, the
 *                       code carries the chat grant and the redirect URI is
 *                       still chat-approved (memberMayHold).
 *   refresh_token       admin claim true: re-check the email against the admin
 *                       allow list, no upstream call. Admin claim false: refuse
 *                       unless member sign-in is on, chat is configured and the
 *                       token holds the chat grant, then re-check the account
 *                       membership with ONE upstream call,
 *                       GET /metrics/me?userId=<sub> with the metrics API key
 *                       (timeout, no redirects). 404 or no accounts is
 *                       invalid_grant; anything else that is not a 200 for
 *                       that same user with accounts (other status, timeout,
 *                       network error, malformed body, a different or null
 *                       userId, metrics not configured) is 503
 *                       temporarily_unavailable so the client keeps its
 *                       refresh token and retries. It never falls back to
 *                       allowing. A new pair carries the same admin status
 *                       and chat grant (or its absence).
 *
 * Admin requests make no upstream call; only a non-admin refresh makes the one
 * membership call above. The allow list and the metrics API key are never
 * logged or returned. Logs carry the user id only; never an email, key, token
 * or code.
 *
 * Single-use codes: codes are stateless, so replay protection is an in-memory
 * set keyed by the SHA-256 of the code, pruned at expiry. It is PER PROCESS: with
 * several replicas a code could be redeemed once per replica inside its 60
 * seconds. PKCE still binds each redemption to the original client.
 */
import { createHash } from "node:crypto";
import type { Context } from "hono";
import {
  ACCESS_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  type AuthCodeClaims,
  signAccessToken,
  signRefreshToken,
  verifyAuthCode,
  verifyClientId,
  verifyPkceS256,
  verifyRefreshToken,
} from "./index.ts";
import { resourceUrl } from "./metadata.ts";
import {
  createChatRedirectAllowlist,
  createRedirectAllowlist,
} from "./redirect-allowlist.ts";

const MAX_BODY_BYTES = 16 * 1024;
/** Membership check budget; well under the client's own refresh deadline. */
const MEMBERSHIP_TIMEOUT_MS = 5000;
const FORM = "application/x-www-form-urlencoded";

export interface TokenOptions {
  signingKey: Buffer;
  /** Public origin of this server; the audience is its /mcp URL. */
  publicUrl: string;
  extraRedirectUris?: readonly string[];
  /** Extra redirect URIs approved for the chat grant. */
  chatRedirectUris?: readonly string[];
  /** Admin allow list; compared case-insensitively. Never logged. */
  adminAllowedEmails: readonly string[];
  /** Account owners and members may hold chat-only tokens. Default off. */
  memberSignIn?: boolean;
  /** Chat tools are configured; members are admitted only with chat. */
  chatEnabled?: boolean;
  /** Metrics service base URL, for the member refresh membership check. */
  metricsUrl?: string;
  /** Metrics API key for that check. Never logged. */
  metricsApiKey?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Receives user-id-only lines. Defaults to console.log. */
  log?: (line: string) => void;
}

export interface SingleUseSet {
  /** True the first time a key is seen; false on reuse. */
  consume(key: string, ttlMs: number): boolean;
  size(): number;
  keys(): IterableIterator<string>;
}

/** Per-process single-use set; keys are hashed, entries pruned at expiry. */
export function createSingleUseSet(now: () => number): SingleUseSet {
  const seen = new Map<string, number>();
  return {
    consume(key, ttlMs) {
      const t = now();
      for (const [k, expiresAt] of seen) if (expiresAt <= t) seen.delete(k);
      const h = createHash("sha256").update(key).digest("base64url");
      if (seen.has(h)) return false;
      seen.set(h, t + ttlMs);
      return true;
    },
    size: () => seen.size,
    keys: () => seen.keys(),
  };
}

/**
 * Pure bindings check for an authorization-code exchange: admin code (or a
 * non-admin code when `memberAllowed`), client_id and redirect_uri equal the
 * code's, redirect URI registered for the client and on the allow list, PKCE
 * S256 verifier matches the code's challenge.
 */
export function checkCodeExchange(
  code: AuthCodeClaims,
  req: { clientId: string; redirectUri: string; codeVerifier: string },
  registeredRedirectUris: readonly string[],
  isAllowed: (uri: string) => boolean,
  memberAllowed = false,
): boolean {
  return (
    (code.admin || memberAllowed) &&
    code.clientId === req.clientId &&
    code.redirectUri === req.redirectUri &&
    registeredRedirectUris.includes(req.redirectUri) &&
    isAllowed(req.redirectUri) &&
    verifyPkceS256(req.codeVerifier, code.codeChallenge)
  );
}

/**
 * Whether a non-admin (account owner or member) may hold a token: member
 * sign-in on, chat configured, the chat grant, and a chat-approved redirect.
 * Every flag defaults to off.
 */
export function memberMayHold(s: {
  memberSignIn?: boolean;
  chatEnabled?: boolean;
  chat: boolean;
  chatApproved: boolean;
}): boolean {
  return (
    s.memberSignIn === true &&
    s.chatEnabled === true &&
    s.chat === true &&
    s.chatApproved === true
  );
}

export type Membership = "member" | "not_member" | "unavailable";

/**
 * Read the metrics identity route's answer to `GET /metrics/me?userId=`.
 * A member only on a 200 naming the SAME user with a non-empty account list:
 * an answer that ignored the user id has a null identity and every account,
 * so it must not pass. 404 (unknown user) or no accounts is not a member;
 * anything else is unavailable.
 */
export function membershipFromMe(
  status: number,
  body: unknown,
  userId: string,
): Membership {
  if (status === 404) return "not_member";
  if (status !== 200) return "unavailable";
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "unavailable";
  }
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.accounts) || typeof b.userId !== "string") {
    return "unavailable";
  }
  if (b.userId !== userId) return "unavailable";
  return b.accounts.length > 0 ? "member" : "not_member";
}

const respond = (c: Context, status: 200 | 400 | 503, body: unknown) =>
  c.json(body as Record<string, unknown>, status, {
    "cache-control": "no-store",
    pragma: "no-cache",
  });

const fail = (c: Context, error: string, description: string) =>
  respond(c, 400, { error, error_description: description });

export function createTokenHandler(options: TokenOptions) {
  const now = options.now ?? Date.now;
  const clock = { now };
  const audience = resourceUrl(options.publicUrl);
  const isAllowed = createRedirectAllowlist(options.extraRedirectUris);
  const isChatApproved = createChatRedirectAllowlist(options.chatRedirectUris);
  const allowed = new Set(
    options.adminAllowedEmails.map((e) => e.trim().toLowerCase()),
  );
  const used = createSingleUseSet(now);
  const log = options.log ?? ((l: string) => console.log(`[mcp-server] ${l}`));
  const doFetch = options.fetch ?? fetch;

  /** The one upstream call: does this non-admin still have a membership? */
  async function membershipOf(userId: string): Promise<Membership> {
    const { metricsUrl, metricsApiKey } = options;
    if (!metricsUrl || !metricsApiKey) return "unavailable";
    try {
      const url = new URL("/metrics/me", metricsUrl);
      url.searchParams.set("userId", userId);
      const res = await doFetch(url, {
        headers: {
          authorization: `Bearer ${metricsApiKey}`,
          accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(MEMBERSHIP_TIMEOUT_MS),
      });
      const body = res.status === 200 ? await res.json() : null;
      return membershipFromMe(res.status, body, userId);
    } catch {
      return "unavailable";
    }
  }

  const issue = (
    c: Context,
    grant: string,
    u: { userId: string; email: string; admin: boolean; chat?: boolean },
  ) => {
    const claims = {
      aud: audience,
      sub: u.userId,
      email: u.email,
      admin: u.admin,
      chat: u.chat === true,
    };
    log(`oauth token issued grant=${grant} user=${u.userId}`);
    return respond(c, 200, {
      access_token: signAccessToken(options.signingKey, claims, clock),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: signRefreshToken(options.signingKey, claims, clock),
    });
  };

  return async (c: Context): Promise<Response> => {
    const ctype = c.req.header("content-type")?.split(";")[0]?.trim();
    if (ctype?.toLowerCase() !== FORM) {
      return fail(c, "invalid_request", `Content-Type must be ${FORM}.`);
    }
    const text = await c.req.text();
    if (text.length > MAX_BODY_BYTES) {
      return fail(c, "invalid_request", "Request body is too large.");
    }
    const params = new URLSearchParams(text);
    const get = (name: string): string | undefined => {
      const all = params.getAll(name);
      return all.length === 1 && all[0] ? all[0] : undefined;
    };
    if ([...new Set(params.keys())].some((k) => params.getAll(k).length > 1)) {
      return fail(c, "invalid_request", "Parameters must not repeat.");
    }

    const grantType = get("grant_type");
    if (!grantType) {
      return fail(c, "invalid_request", "grant_type is required.");
    }

    if (grantType === "authorization_code") {
      const codeStr = get("code");
      const redirectUri = get("redirect_uri");
      const clientId = get("client_id");
      const codeVerifier = get("code_verifier");
      if (!codeStr || !redirectUri || !clientId || !codeVerifier) {
        return fail(
          c,
          "invalid_request",
          "code, redirect_uri, client_id and code_verifier are required.",
        );
      }
      let registered: string[];
      try {
        registered = verifyClientId(
          options.signingKey,
          clientId,
          clock,
        ).redirectUris;
      } catch {
        return fail(c, "invalid_client", "Unknown client.");
      }
      const invalidGrant = () =>
        fail(c, "invalid_grant", "The authorization code is invalid.");
      let code: AuthCodeClaims;
      try {
        code = verifyAuthCode(options.signingKey, codeStr, clock);
      } catch {
        return invalidGrant();
      }
      const chatApproved = isChatApproved(redirectUri);
      const memberAllowed = memberMayHold({
        memberSignIn: options.memberSignIn,
        chatEnabled: options.chatEnabled,
        chat: code.chat === true,
        chatApproved,
      });
      if (
        !checkCodeExchange(
          code,
          { clientId, redirectUri, codeVerifier },
          registered,
          isAllowed,
          memberAllowed,
        )
      ) {
        return invalidGrant();
      }
      if (!used.consume(codeStr, AUTH_CODE_TTL_SECONDS * 1000)) {
        return invalidGrant();
      }
      return issue(c, "authorization_code", {
        ...code,
        chat: code.chat === true && chatApproved,
      });
    }

    if (grantType === "refresh_token") {
      const refresh = get("refresh_token");
      if (!refresh) {
        return fail(c, "invalid_request", "refresh_token is required.");
      }
      const clientId = get("client_id");
      if (clientId) {
        try {
          verifyClientId(options.signingKey, clientId, clock);
        } catch {
          return fail(c, "invalid_client", "Unknown client.");
        }
      }
      let claims: ReturnType<typeof verifyRefreshToken>;
      try {
        claims = verifyRefreshToken(
          options.signingKey,
          refresh,
          audience,
          clock,
        );
      } catch {
        return fail(c, "invalid_grant", "The refresh token is invalid.");
      }
      const invalid = () =>
        fail(c, "invalid_grant", "The refresh token is invalid.");
      if (claims.admin) {
        if (!allowed.has(claims.email.trim().toLowerCase())) return invalid();
        return issue(c, "refresh_token", claims);
      }
      // A non-admin: the switch and the grant first, then membership.
      if (
        options.memberSignIn !== true ||
        options.chatEnabled !== true ||
        !claims.chat
      ) {
        return invalid();
      }
      const membership = await membershipOf(claims.userId);
      if (membership === "member") return issue(c, "refresh_token", claims);
      log(
        `oauth refresh refused reason=${membership === "not_member" ? "no_membership" : "membership_check_unavailable"} user=${claims.userId}`,
      );
      if (membership === "not_member") return invalid();
      return respond(c, 503, {
        error: "temporarily_unavailable",
        error_description:
          "The membership check is unavailable. Try again shortly.",
      });
    }

    return fail(c, "unsupported_grant_type", "Unsupported grant_type.");
  };
}
