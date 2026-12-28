/**
 * RFC 7591 dynamic client registration, stateless: the client_id is a signed
 * token carrying the registered redirect URIs and nothing is stored.
 * Never logs request bodies, URIs or tokens.
 */
import type { Context } from "hono";
import { signClientId } from "./index.ts";
import { createRedirectAllowlist } from "./redirect-allowlist.ts";

export const MAX_REDIRECT_URIS = 10;
export const MAX_REDIRECT_URI_LENGTH = 2048;

export interface RegistrationOptions {
  signingKey: Buffer;
  /** Extra exact-match redirect URIs beyond the built-in allow list. */
  extraRedirectUris?: readonly string[];
}

const fail = (c: Context, error: string, description: string) =>
  c.json({ error, error_description: description }, 400, {
    "cache-control": "no-store",
  });

export function createRegistrationHandler(options: RegistrationOptions) {
  const isAllowed = createRedirectAllowlist(options.extraRedirectUris);
  return async (c: Context): Promise<Response> => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, "invalid_client_metadata", "Body must be a JSON object.");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return fail(c, "invalid_client_metadata", "Body must be a JSON object.");
    }
    const uris = (body as Record<string, unknown>).redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0) {
      return fail(
        c,
        "invalid_redirect_uri",
        "redirect_uris must be a non-empty array of strings.",
      );
    }
    if (uris.length > MAX_REDIRECT_URIS) {
      return fail(
        c,
        "invalid_redirect_uri",
        `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`,
      );
    }
    if (!uris.every((u) => typeof u === "string")) {
      return fail(
        c,
        "invalid_redirect_uri",
        "redirect_uris must be a non-empty array of strings.",
      );
    }
    const list = uris as string[];
    if (list.some((u) => u.length > MAX_REDIRECT_URI_LENGTH || !isAllowed(u))) {
      return fail(
        c,
        "invalid_redirect_uri",
        "A redirect_uri is not on the allow list.",
      );
    }
    const redirectUris = [...new Set(list)];
    return c.json(
      {
        client_id: signClientId(options.signingKey, redirectUris),
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
      { "cache-control": "no-store" },
    );
  };
}
