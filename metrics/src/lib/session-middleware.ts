/**
 * lib/session-middleware.ts
 * Shared Hono middleware factory for session cookie verification.
 *
 * Usage:
 *   app.use('*', createSessionMiddleware(secret, consoleSessions))
 *
 * On success: sets c.get('session') with { userId, email, name } and calls next().
 * On missing/invalid/expired session: redirects to /admin/login?returnTo=<encoded-path>.
 *   Only the session cookie is considered; an Authorization header never bypasses
 *   this check.
 * A cookie that passes is then confirmed with the console on every request:
 *   refused → the same login redirect; unavailable → 503.
 * On missing secret: returns 500 Internal Server Error (not a redirect).
 *
 * The session cookie is "admin_session" — the JWT issued by the admin service on
 * Google-OAuth login, a HS256 JWT signed with SHIPWRIGHT_SESSION_SECRET containing
 * { userId, email, iat, exp }. Metrics reuses the admin session directly (the admin
 * is the suite's auth provider); `name` is optional and falls back to `email`.
 */

import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { verify } from "hono/jwt";
import type { ConsoleSessionClient } from "./console-session.ts";

// The session cookie + login path are owned by the admin service — metrics
// consumes the admin's session rather than issuing its own.
export const SESSION_COOKIE = "admin_session";
const ADMIN_LOGIN_PATH = "/admin/login";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SessionPayload {
  userId: string;
  email: string;
  name: string;
}

// Hono context variables type — services use this to type c.get('session')
type SessionEnv = { Variables: { session: SessionPayload } };

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Creates a Hono middleware that reads and verifies the admin_session cookie.
 *
 * @param secret - The JWT signing secret (SHIPWRIGHT_SESSION_SECRET). Pass empty string to
 *                 trigger a 500 response (guards against missing env var at call site).
 * @param consoleSessions - Asks the console whether the session is still live.
 */
export function createSessionMiddleware(
  secret: string,
  consoleSessions: ConsoleSessionClient,
) {
  return createMiddleware<SessionEnv>(async (c, next) => {
    // Missing secret is a server misconfiguration — return 500, not a login redirect
    if (!secret) {
      console.error(
        "[session-middleware] SHIPWRIGHT_SESSION_SECRET is not set",
      );
      return c.text("Internal Server Error", 500);
    }

    const token = getCookie(c, SESSION_COOKIE);
    const returnTo = encodeURIComponent(c.req.path);
    const loginRedirect = `${ADMIN_LOGIN_PATH}?returnTo=${returnTo}`;

    // Missing or empty cookie → redirect to login
    if (!token) {
      return c.redirect(loginRedirect, 302);
    }

    // Verify JWT — any error (expired, malformed, wrong secret) → redirect
    let payload: Record<string, unknown>;
    try {
      payload = (await verify(token, secret, "HS256")) as Record<
        string,
        unknown
      >;
    } catch (err) {
      // Log the error type at debug level — don't expose details to the client
      const errType = err instanceof Error ? err.constructor.name : "unknown";
      console.debug(`[session-middleware] JWT verify failed: ${errType}`);
      return c.redirect(loginRedirect, 302);
    }

    // Validate required fields are present — treat partial payloads as invalid.
    // `name` is optional (the admin session omits it); fall back to email so the
    // dashboard always has a display value.
    const { userId, email, name } = payload;
    if (
      typeof userId !== "string" ||
      !userId ||
      typeof email !== "string" ||
      !email
    ) {
      console.debug("[session-middleware] JWT missing required fields");
      return c.redirect(loginRedirect, 302);
    }

    const status = await consoleSessions.check(token);
    if (status === "refused") {
      return c.redirect(loginRedirect, 302);
    }
    if (status === "unavailable") {
      return c.text("Service Unavailable", 503);
    }

    const displayName = typeof name === "string" && name ? name : email;
    c.set("session", { userId, email, name: displayName });
    await next();
  });
}
