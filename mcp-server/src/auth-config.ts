/**
 * mcp-server/src/auth-config.ts
 *
 * Pure inbound-auth configuration loader. Two credentials can be configured:
 *   - SHIPWRIGHT_MCP_SERVER_TOKEN: optional static service token for
 *     in-cluster and local callers (service identity).
 *   - OAuth: on when SHIPWRIGHT_MCP_SERVER_PUBLIC_URL (the public origin of
 *     this server) and SHIPWRIGHT_MCP_SERVER_SIGNING_KEY are both set.
 * With neither configured the server refuses to start. Exactly one of the
 * OAuth pair set is a misconfiguration and is refused, naming the other.
 * Error messages name variables only, never their values.
 */

import { deriveSigningKey, OAuthError, SIGNING_KEY_VAR } from "./oauth/index.ts";

export const SERVICE_TOKEN_VAR = "SHIPWRIGHT_MCP_SERVER_TOKEN";
export const PUBLIC_URL_VAR = "SHIPWRIGHT_MCP_SERVER_PUBLIC_URL";

export interface OAuthConfig {
  /** Public origin of this server, no trailing slash, e.g. https://mcp.example.com */
  publicUrl: string;
  signingKey: Buffer;
}

export interface AuthConfig {
  serviceToken?: string;
  oauth?: OAuthConfig;
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

export function loadAuthConfig(
  env: Record<string, string | undefined>,
): AuthConfig {
  const get = (name: string) => env[name]?.trim() || undefined;
  const serviceToken = get(SERVICE_TOKEN_VAR);
  const publicUrl = get(PUBLIC_URL_VAR);
  const signingKey = get(SIGNING_KEY_VAR);

  if (publicUrl && !signingKey) {
    throw new AuthConfigError(
      `${PUBLIC_URL_VAR} is set, so ${SIGNING_KEY_VAR} must be set too.`,
    );
  }
  if (signingKey && !publicUrl) {
    throw new AuthConfigError(
      `${SIGNING_KEY_VAR} is set, so ${PUBLIC_URL_VAR} must be set too.`,
    );
  }

  let oauth: OAuthConfig | undefined;
  if (publicUrl) {
    if (!URL.canParse(publicUrl)) {
      throw new AuthConfigError(`${PUBLIC_URL_VAR} must be a valid absolute URL.`);
    }
    const url = new URL(publicUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new AuthConfigError(`${PUBLIC_URL_VAR} must be an http(s) URL.`);
    }
    try {
      oauth = { publicUrl: url.origin, signingKey: deriveSigningKey(env) };
    } catch (err) {
      if (err instanceof OAuthError) throw new AuthConfigError(err.message);
      throw err;
    }
  }

  if (!serviceToken && !oauth) {
    throw new AuthConfigError(
      `No inbound auth configured: set ${SERVICE_TOKEN_VAR}, or both ${PUBLIC_URL_VAR} and ${SIGNING_KEY_VAR}. mcp-server refuses to start without inbound auth configured.`,
    );
  }

  return { ...(serviceToken && { serviceToken }), ...(oauth && { oauth }) };
}
