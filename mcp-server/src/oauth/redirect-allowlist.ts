/**
 * Redirect URI allow list for dynamic client registration.
 *
 * Allowed: Claude's hosted callback (plus any operator-configured extras), each
 * matched by exact string, and loopback callbacks on any port. A loopback URI
 * is exactly http://localhost[:port]/callback or http://127.0.0.1[:port]/callback
 * — no userinfo, query or fragment.
 *
 * The chat-approved list is separate and decides which clients may receive
 * the chat grant: Claude's hosted callback and loopback by default, plus only
 * the URIs explicitly listed for chat. An address on the extra-redirect list
 * alone can register and sign in but never receives the grant, so an agent's
 * own MCP connector cannot hold a person's chat connection.
 */

export const CLAUDE_HOSTED_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const LOOPBACK =
  /^http:\/\/(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?\/callback$/;

export function isLoopbackCallback(uri: string): boolean {
  const m = LOOPBACK.exec(uri);
  if (!m) return false;
  if (m[1] === undefined) return true;
  const port = Number(m[1]);
  return port >= 1 && port <= 65535;
}

export function createRedirectAllowlist(
  extraUris: readonly string[] = [],
): (uri: string) => boolean {
  const exact = new Set<string>([CLAUDE_HOSTED_CALLBACK, ...extraUris]);
  return (uri) => exact.has(uri) || isLoopbackCallback(uri);
}

/** Redirect URIs that may receive the chat grant (exact match + loopback). */
export function createChatRedirectAllowlist(
  chatUris: readonly string[] = [],
): (uri: string) => boolean {
  const exact = new Set<string>([CLAUDE_HOSTED_CALLBACK, ...chatUris]);
  return (uri) => exact.has(uri) || isLoopbackCallback(uri);
}
