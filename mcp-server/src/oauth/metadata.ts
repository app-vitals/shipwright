/**
 * mcp-server/src/oauth/metadata.ts
 *
 * Unauthenticated OAuth discovery documents (Claude's servers fetch these
 * before any token exists):
 *   - RFC 9728 protected-resource metadata, at the root well-known path and the
 *     path-suffixed form for the /mcp resource.
 *   - RFC 8414 authorization-server metadata (this server is the sole
 *     authorization server).
 */

import type { Hono } from "hono";

export const MCP_PATH = "/mcp";
export const OAUTH_BASE_PATH = "/mcp/oauth";
export const PRM_PATH = "/.well-known/oauth-protected-resource";
export const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";

/** The public MCP URL: the resource and the audience of access tokens. */
export const resourceUrl = (publicUrl: string): string =>
  `${publicUrl}${MCP_PATH}`;

export const resourceMetadataUrl = (publicUrl: string): string =>
  `${publicUrl}${PRM_PATH}${MCP_PATH}`;

export function protectedResourceMetadata(publicUrl: string) {
  return {
    resource: resourceUrl(publicUrl),
    authorization_servers: [publicUrl],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationServerMetadata(publicUrl: string) {
  return {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}${OAUTH_BASE_PATH}/authorize`,
    token_endpoint: `${publicUrl}${OAUTH_BASE_PATH}/token`,
    registration_endpoint: `${publicUrl}${OAUTH_BASE_PATH}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };
}

export function mountOAuthMetadata(app: Hono, publicUrl: string): void {
  const prm = protectedResourceMetadata(publicUrl);
  const asm = authorizationServerMetadata(publicUrl);
  app.get(PRM_PATH, (c) => c.json(prm));
  app.get(`${PRM_PATH}${MCP_PATH}`, (c) => c.json(prm));
  app.get(AS_METADATA_PATH, (c) => c.json(asm));
}
