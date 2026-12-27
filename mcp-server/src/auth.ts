/**
 * mcp-server/src/auth.ts
 * Inbound bearer-token auth middleware for the MCP server (TSM-2.6).
 *
 * mcp-server has no database and no per-caller token service — unlike
 * task-store's `createBearerAuthMiddleware` (see task-store/src/auth.ts),
 * which validates against a DB-backed TokenService. This is a much simpler
 * static single-secret comparison: the server is configured with exactly one
 * token (SHIPWRIGHT_MCP_SERVER_TOKEN, read by main.ts) and every request must
 * present it.
 *
 * The 401 response SHAPE matches task-store's convention exactly, so clients
 * (and operators) see a consistent contract across Shipwright HTTP services:
 *   - Missing or malformed (non-"Bearer ") Authorization header ->
 *     { error: "Unauthorized" }, 401, WWW-Authenticate: Bearer
 *   - Present but wrong token ->
 *     { error: "Unauthorized" }, 401, WWW-Authenticate: Bearer error="invalid_token"
 *
 * Token comparison is constant-time (`node:crypto`'s `timingSafeEqual`) to
 * avoid leaking the secret's length or content via response-time side
 * channels.
 */

import { timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { verifyAccessToken } from "./oauth/index.ts";
import type { Identity } from "./tools/tool-module.ts";

/**
 * Constant-time string comparison. Returns `false` immediately on a length
 * mismatch (length isn't the secret — only the byte content is), and only
 * calls `timingSafeEqual` when both buffers are the same length, since
 * `timingSafeEqual` throws on mismatched lengths.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Build a bearer-auth middleware that requires every request to present
 * `Authorization: Bearer <token>` matching the configured `token` exactly.
 */
export function createBearerAuthMiddleware(token: string): MiddlewareHandler {
  return async (c, next) => {
    const authHeader = c.req.header("Authorization");

    if (authHeader === undefined || !authHeader.startsWith("Bearer ")) {
      return c.json({ error: "Unauthorized" }, 401, {
        "WWW-Authenticate": "Bearer",
      });
    }

    const raw = authHeader.slice(7).trim();
    if (!constantTimeEqual(raw, token)) {
      return c.json({ error: "Unauthorized" }, 401, {
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      });
    }

    return next();
  };
}

export interface McpAuthOptions {
  /** Static service token; absent when only OAuth is configured. */
  serviceToken?: string;
  /** OAuth access-token verification; absent when OAuth is off. */
  oauth?: {
    signingKey: Buffer;
    /** The public MCP URL, the required audience. */
    audience: string;
    /** Advertised in the 401 challenge so clients can discover the server. */
    resourceMetadataUrl: string;
    /**
     * Account owners and members may sign in (chat only). Default off: an
     * access token with `admin: false` is then rejected, so turning the
     * setting off takes effect at once, not when tokens expire.
     */
    memberSignIn?: boolean;
  };
  now?: () => number;
}

/** Read the identity the auth middleware attached to this request. */
export const getIdentity = (c: Context): Identity | undefined =>
  c.get("identity" as never) as Identity | undefined;

/**
 * Bearer check accepting the optional service token and OAuth access tokens.
 * A request with no credentials gets 401 with
 * `WWW-Authenticate: Bearer resource_metadata="..."` (when OAuth is on) so an
 * MCP client can start discovery. The matched identity is stored on the
 * context for the MCP transport to hand to tools.
 */
export function createMcpAuthMiddleware(
  options: McpAuthOptions,
): MiddlewareHandler {
  const { serviceToken, oauth } = options;
  const challenge = (error?: string) => {
    const params = [
      ...(oauth ? [`resource_metadata="${oauth.resourceMetadataUrl}"`] : []),
      ...(error ? [`error="${error}"`] : []),
    ];
    return params.length > 0 ? `Bearer ${params.join(", ")}` : "Bearer";
  };

  return async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (authHeader === undefined || !authHeader.startsWith("Bearer ")) {
      return c.json({ error: "Unauthorized" }, 401, {
        "WWW-Authenticate": challenge(),
      });
    }

    const raw = authHeader.slice(7).trim();
    let identity: Identity | undefined;
    if (serviceToken && constantTimeEqual(raw, serviceToken)) {
      identity = { kind: "service" };
    } else if (oauth) {
      try {
        const claims = verifyAccessToken(oauth.signingKey, raw, oauth.audience, {
          now: options.now,
        });
        if (!claims.admin && oauth.memberSignIn !== true) {
          throw new Error("member sign-in is off");
        }
        identity = {
          kind: "user",
          userId: claims.userId,
          email: claims.email,
          admin: claims.admin,
          chat: claims.chat,
        };
      } catch {
        // fall through to invalid_token
      }
    }

    if (!identity) {
      return c.json({ error: "Unauthorized" }, 401, {
        "WWW-Authenticate": challenge("invalid_token"),
      });
    }
    c.set("identity" as never, identity as never);
    return next();
  };
}
