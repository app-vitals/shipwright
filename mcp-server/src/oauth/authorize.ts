/**
 * OAuth authorization endpoint, resume step and consent for the read-only MCP
 * server. Sign-in is delegated to the admin session: the browser's cookie is
 * forwarded to the metrics service (`/metrics/me`) to learn who it belongs to.
 *
 *   GET  /mcp/oauth/authorize  validate the request, then
 *                              - no session: park it in a signed cookie and
 *                                redirect to the admin sign-in (returnTo resume)
 *                              - non-admin: plain refusal page, no code
 *                              - admin: consent page
 *   GET  /mcp/oauth/resume     restore the parked request after sign-in
 *   POST /mcp/oauth/consent    Allow issues a 60-second code; Deny returns access_denied
 *
 * Chat grant: when chat is enabled on this server and the redirect URI is on
 * the chat-approved list (redirect-allowlist.ts), the consent page states that
 * the connection can send messages to agents as the person, and Allow issues
 * a code carrying the grant. Any other client sees the read-only page and gets
 * no grant. The binding covers the grant, so Allow only ever issues what the
 * page said.
 *
 * The parked-request cookie is SameSite=Lax, so a cross-site POST to /consent
 * carries no cookie and is refused (that is the CSRF defence). The email is
 * shown on the consent page only; nothing here logs it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  RESUME_COOKIE_TTL_SECONDS,
  signAuthCode,
  signResumeCookie,
  verifyClientId,
  verifyResumeCookie,
} from "./index.ts";
import { OAUTH_BASE_PATH } from "./metadata.ts";
import { createChatRedirectAllowlist } from "./redirect-allowlist.ts";

export const RESUME_COOKIE_NAME = "mcp_oauth_resume";
export const RESUME_PATH = `${OAUTH_BASE_PATH}/resume`;
export const CONSENT_PATH = `${OAUTH_BASE_PATH}/consent`;
export const ADMIN_LOGIN_PATH = "/admin/login";

const IDENTITY_TIMEOUT_MS = 5000;
const MAX_PARAM_LENGTH = 2048;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export interface AuthorizeOptions {
  signingKey: Buffer;
  /** Public origin of this server; decides the cookie Secure flag. */
  publicUrl: string;
  /** Base URL of the metrics service. */
  metricsUrl?: string;
  /** Chat tools are configured; without it no chat grant is offered. */
  chatEnabled?: boolean;
  /** Extra redirect URIs approved for the chat grant (see redirect-allowlist.ts). */
  chatRedirectUris?: readonly string[];
  fetch?: typeof fetch;
  now?: () => number;
}

type Identity =
  | { kind: "none" }
  | { kind: "user"; userId: string; email: string; admin: boolean };

interface ParkedRequest {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(
  c: Context,
  status: 200 | 400 | 401 | 403 | 502 | 503,
  title: string,
  body: string,
  formActionOrigin?: string,
) {
  // Chrome applies form-action to the redirect after a form post, so the
  // consent page must also allow the redirect target's origin.
  const formAction = formActionOrigin ? `'self' ${formActionOrigin}` : "'self'";
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${esc(title)}</h1>${body}</body></html>`,
    status,
    {
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy":
        `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
    },
  );
}

export function createAuthorizeHandlers(options: AuthorizeOptions) {
  const doFetch = options.fetch ?? fetch;
  const secure = options.publicUrl.startsWith("https:");
  const clock = { now: options.now };
  const isChatApproved = createChatRedirectAllowlist(options.chatRedirectUris);
  /** Whether this request is offered (and on Allow, issued) the chat grant. */
  const offersChat = (req: ParkedRequest) =>
    options.chatEnabled === true && isChatApproved(req.redirect_uri);

  async function identityOf(c: Context): Promise<Identity | "unavailable"> {
    const cookie = c.req.header("cookie");
    if (!options.metricsUrl) return "unavailable";
    if (!cookie) return { kind: "none" };
    try {
      const res = await doFetch(new URL("/metrics/me", options.metricsUrl), {
        headers: { cookie, accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) return { kind: "none" };
      if (!res.ok) return "unavailable";
      const b = (await res.json()) as Record<string, unknown>;
      if (typeof b.userId !== "string" || !b.userId) return { kind: "none" };
      return {
        kind: "user",
        userId: b.userId,
        email: typeof b.email === "string" ? b.email : "",
        admin: b.isPlatformAdmin === true,
      };
    } catch {
      return "unavailable";
    }
  }

  const park = (c: Context, req: ParkedRequest) =>
    setCookie(
      c,
      RESUME_COOKIE_NAME,
      signResumeCookie(options.signingKey, { ...req }, clock),
      {
        path: OAUTH_BASE_PATH,
        httpOnly: true,
        secure,
        sameSite: "Lax",
        maxAge: RESUME_COOKIE_TTL_SECONDS,
      },
    );

  const unpark = (c: Context): ParkedRequest | null => {
    const raw = getCookie(c, RESUME_COOKIE_NAME);
    if (!raw) return null;
    try {
      const d = verifyResumeCookie(options.signingKey, raw, clock);
      const { client_id, redirect_uri, state, code_challenge } = d;
      if (
        typeof client_id !== "string" ||
        typeof redirect_uri !== "string" ||
        typeof state !== "string" ||
        typeof code_challenge !== "string"
      ) {
        return null;
      }
      // Re-check the binding: a cookie is only as good as the client it names.
      if (
        !verifyClientId(
          options.signingKey,
          client_id,
          clock,
        ).redirectUris.includes(redirect_uri)
      ) {
        return null;
      }
      return { client_id, redirect_uri, state, code_challenge };
    } catch {
      return null;
    }
  };

  const redirectTo = (req: ParkedRequest, params: Record<string, string>) => {
    const url = new URL(req.redirect_uri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (req.state) url.searchParams.set("state", req.state);
    return url.toString();
  };

  // Binds the consent form to the exact request shown: a parallel /authorize
  // that overwrites the cookie yields a different binding, so Allow is refused.
  const bindingOf = (req: ParkedRequest) =>
    createHmac("sha256", options.signingKey)
      .update(
        JSON.stringify([
          "consent-binding",
          req.client_id,
          req.redirect_uri,
          req.state,
          req.code_challenge,
          offersChat(req),
        ]),
      )
      .digest("hex");

  const bindingMatches = (req: ParkedRequest, given: unknown) => {
    if (typeof given !== "string") return false;
    const a = Buffer.from(bindingOf(req));
    const b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const clientLabel = (req: ParkedRequest) => new URL(req.redirect_uri).host;

  const refusal = (c: Context) => {
    deleteCookie(c, RESUME_COOKIE_NAME, { path: OAUTH_BASE_PATH });
    return page(
      c,
      403,
      "Access denied",
      "<p>Only platform administrators can connect to this server. No access was granted.</p>",
    );
  };

  const unavailable = (c: Context) =>
    page(
      c,
      options.metricsUrl ? 502 : 503,
      "Sign-in unavailable",
      "<p>The sign-in service could not be reached. Try again shortly.</p>",
    );

  const scopeText = (req: ParkedRequest, email: string) =>
    offersChat(req)
      ? `<p>It can read Shipwright metrics and task data. <strong>It can also send messages to agents as you (${esc(email)})</strong>, read their replies, rename threads and cancel unanswered messages in the conversations you can see.</p>`
      : "<p>Access is read-only: it can read Shipwright metrics and task data, and cannot change anything.</p>";

  const consent = (c: Context, req: ParkedRequest, email: string) =>
    page(
      c,
      200,
      "Allow access?",
      `<p><strong>${esc(clientLabel(req))}</strong> wants to connect as <strong>${esc(email)}</strong>.</p>${scopeText(req, email)}<form method="post" action="${CONSENT_PATH}"><input type="hidden" name="binding" value="${bindingOf(req)}"><button name="decision" value="allow" type="submit">Allow</button> <button name="decision" value="deny" type="submit">Deny</button></form>`,
      new URL(req.redirect_uri).origin,
    );

  async function present(c: Context, req: ParkedRequest) {
    const who = await identityOf(c);
    if (who === "unavailable") return unavailable(c);
    if (who.kind === "none") {
      park(c, req);
      return c.redirect(
        `${ADMIN_LOGIN_PATH}?returnTo=${encodeURIComponent(RESUME_PATH)}`,
        302,
      );
    }
    if (!who.admin) return refusal(c);
    park(c, req);
    return consent(c, req, who.email);
  }

  const authorize = async (c: Context): Promise<Response> => {
    const q = (n: string) => {
      const v = c.req.query(n) ?? "";
      return v.length <= MAX_PARAM_LENGTH ? v : "";
    };
    const clientId = q("client_id");
    const redirectUri = q("redirect_uri");
    let uris: string[];
    try {
      uris = verifyClientId(options.signingKey, clientId, clock).redirectUris;
    } catch {
      return page(
        c,
        400,
        "Invalid request",
        "<p>Unknown or expired client.</p>",
      );
    }
    // Never redirect to an unregistered URI: show the error instead.
    if (!uris.includes(redirectUri)) {
      return page(
        c,
        400,
        "Invalid request",
        "<p>The redirect address is not registered for this client.</p>",
      );
    }
    const req: ParkedRequest = {
      client_id: clientId,
      redirect_uri: redirectUri,
      state: q("state"),
      code_challenge: q("code_challenge"),
    };
    const bad = (error: string) => c.redirect(redirectTo(req, { error }), 302);
    if (q("response_type") !== "code") return bad("unsupported_response_type");
    if (
      !CHALLENGE_RE.test(req.code_challenge) ||
      q("code_challenge_method") !== "S256"
    ) {
      return bad("invalid_request");
    }
    return present(c, req);
  };

  const resume = async (c: Context): Promise<Response> => {
    const req = unpark(c);
    if (!req) {
      deleteCookie(c, RESUME_COOKIE_NAME, { path: OAUTH_BASE_PATH });
      return page(
        c,
        400,
        "Request expired",
        "<p>This sign-in request is invalid or has expired. Start again from the client.</p>",
      );
    }
    const who = await identityOf(c);
    if (who === "unavailable") return unavailable(c);
    if (who.kind === "none") {
      return page(
        c,
        401,
        "Sign-in required",
        "<p>You are not signed in. Start again from the client.</p>",
      );
    }
    if (!who.admin) return refusal(c);
    return consent(c, req, who.email);
  };

  const decide = async (c: Context): Promise<Response> => {
    const req = unpark(c);
    if (!req) {
      return page(
        c,
        400,
        "Request expired",
        "<p>This sign-in request is invalid or has expired. Start again from the client.</p>",
      );
    }
    let decision: unknown;
    let binding: unknown;
    try {
      const body = await c.req.parseBody();
      decision = body.decision;
      binding = body.binding;
    } catch {
      decision = undefined;
    }
    const who = await identityOf(c);
    if (who === "unavailable") return unavailable(c);
    if (who.kind === "none") {
      return page(
        c,
        401,
        "Sign-in required",
        "<p>You are not signed in. Start again from the client.</p>",
      );
    }
    if (!who.admin) return refusal(c);
    if (!bindingMatches(req, binding)) {
      deleteCookie(c, RESUME_COOKIE_NAME, { path: OAUTH_BASE_PATH });
      return page(
        c,
        400,
        "Request changed",
        "<p>The request changed after this page was shown. No access was granted. Start again from the client.</p>",
      );
    }
    deleteCookie(c, RESUME_COOKIE_NAME, { path: OAUTH_BASE_PATH });
    if (decision !== "allow")
      return c.redirect(redirectTo(req, { error: "access_denied" }), 302);
    const code = signAuthCode(
      options.signingKey,
      {
        userId: who.userId,
        email: who.email,
        admin: true,
        clientId: req.client_id,
        redirectUri: req.redirect_uri,
        codeChallenge: req.code_challenge,
        chat: offersChat(req),
      },
      clock,
    );
    return c.redirect(redirectTo(req, { code }), 302);
  };

  return { authorize, resume, decide };
}
