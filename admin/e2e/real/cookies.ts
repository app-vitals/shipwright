/**
 * admin/e2e/real/cookies.ts
 *
 * Mints the `admin_session` cookie with the stack's session secret, the same
 * way admin/e2e/agents-page.e2e.ts does. No sign-in route is involved. The
 * `isAdmin` claim is re-derived from the admin allowlist on renewal, so the
 * platform admin is also listed in SHIPWRIGHT_ADMIN_ALLOWED_EMAILS.
 */

import type { BrowserContext } from "@playwright/test";
import { sign } from "hono/jwt";
import { SESSION_COOKIE, SESSION_SECRET } from "./config.ts";

export async function mintSessionToken(user: {
  userId: string;
  email: string;
  isAdmin?: boolean;
}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return sign(
    {
      userId: user.userId,
      email: user.email,
      isAdmin: user.isAdmin === true,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
}

export async function signIn(
  context: BrowserContext,
  user: { userId: string; email: string; isAdmin?: boolean },
): Promise<void> {
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: await mintSessionToken(user),
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}
