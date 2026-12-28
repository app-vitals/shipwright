/**
 * mcp-server/src/main.ts
 *
 * HTTP entry point for the Shipwright MCP server.
 *
 * Serves the Hono app (health check, stateless MCP Streamable HTTP transport, and the
 * human-readable /mcp/tools listing) via Bun.serve. Remote MCP clients
 * (e.g. Claude Desktop custom connectors) connect to POST/GET/DELETE /mcp.
 *
 * This service has no database — unlike task-store's main.ts, there's no
 * migration preflight to run here, and the MCP transport is stateless (see
 * http-transport.ts), so there are no background jobs either.
 *
 * Inbound auth (TSM-2.6): auth-config.ts reads SHIPWRIGHT_MCP_SERVER_TOKEN
 * (optional service token) and the OAuth pair SHIPWRIGHT_MCP_SERVER_PUBLIC_URL
 * + SHIPWRIGHT_MCP_SERVER_SIGNING_KEY. The service fails closed — it refuses
 * to start at all — if neither is configured, since exposing mcp-server
 * without inbound auth would let anyone who finds the URL proxy
 * authenticated reads of the upstream services (see auth.ts).
 *
 * Upstream config + start check: see config.ts and start-check.ts.
 *
 *   bun run mcp-server/src/main.ts
 */

import { type AuthConfig, loadAuthConfig } from "./auth-config.ts";
import {
  ConfigError,
  loadAdminAllowedEmails,
  loadChatMaxFileBytes,
  loadChatMaxWaitSeconds,
  loadChatRedirectUris,
  loadConfig,
  loadExtraRedirectUris,
  loadMemberSignIn,
} from "./config.ts";
import { startHttpServer } from "./http-server.ts";
import { createApp } from "./index.ts";
import { runStartCheck } from "./start-check.ts";
import { chatClientFor } from "./tools/chat/chat-context.ts";

const DEFAULT_PORT = 3010;

// Inbound auth: the optional service token and/or OAuth (public URL + signing
// key). With neither configured the service refuses to start.
let auth: AuthConfig;
try {
  auth = loadAuthConfig(process.env);
} catch (err) {
  console.error(
    `[mcp-server] ${err instanceof Error ? err.message : "auth config failed"}`,
  );
  process.exit(78);
}

// Upstream credentials (SHIPWRIGHT_TASK_STORE_URL/TOKEN required;
// SHIPWRIGHT_METRICS_URL/API_KEY optional as a pair until the chart supplies
// them): fail fast (exit 78) naming any missing variable, then do one GET
// against each configured upstream (exit 1 on failure). A write-capable
// task-store token only logs a warning. Chat (SHIPWRIGHT_MCP_SERVER_ADMIN_URL
// + SHIPWRIGHT_MCP_SERVER_CHAT_KEY) is both-or-neither: only one set exits 78.
// Values are never logged (see config.ts / start-check.ts). The chat wait
// maximum (SHIPWRIGHT_MCP_SERVER_CHAT_MAX_WAIT_SECONDS, default 45) must be a
// whole number from 1 to 180, else exit 78. The inline file maximum
// (SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES, default 1048576) must be a whole
// number from 1 to 10485760, else exit 78.
let upstreams: ReturnType<typeof loadConfig>;
let maxWaitSeconds: number;
let maxFileBytes: number;
try {
  upstreams = loadConfig(process.env);
  maxWaitSeconds = loadChatMaxWaitSeconds(process.env);
  maxFileBytes = loadChatMaxFileBytes(process.env);
  await runStartCheck(upstreams, {
    info: (m) => console.log(`[mcp-server] ${m}`),
    warn: (m) => console.warn(`[mcp-server] WARNING: ${m}`),
  });
} catch (err) {
  const message = err instanceof Error ? err.message : "start check failed";
  console.error(`[mcp-server] ${message}`);
  process.exit(err instanceof ConfigError ? 78 : 1);
}

const port = Number(process.env.PORT ?? DEFAULT_PORT);

// OAuth client registration is enabled with OAuth (public URL + signing key);
// a set-but-invalid extra or chat redirect list
// (SHIPWRIGHT_MCP_SERVER_CHAT_REDIRECT_URIS: extra URIs that may receive the
// chat grant beyond the hosted callback and loopback), or a missing/empty
// admin allow list
// (SHIPWRIGHT_ADMIN_ALLOWED_EMAILS, checked on token refresh), fails startup
// (exit 78). The allow list is never logged. Member sign-in
// (SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN: unset/blank/"false" off, "true" on,
// anything else exit 78) lets account owners and members sign in, chat only;
// their refresh re-checks membership with the metrics API key.
let extraRedirectUris: string[] = [];
let chatRedirectUris: string[] = [];
let adminAllowedEmails: string[] = [];
let memberSignIn = false;
try {
  if (auth.oauth) {
    extraRedirectUris = loadExtraRedirectUris(process.env);
    chatRedirectUris = loadChatRedirectUris(process.env);
    adminAllowedEmails = loadAdminAllowedEmails(process.env);
    memberSignIn = loadMemberSignIn(process.env);
  }
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`[mcp-server] ${err.message}`);
  process.exit(78);
}

const app = createApp({
  token: auth.serviceToken,
  oauth: auth.oauth && {
    ...auth.oauth,
    extraRedirectUris,
    chatRedirectUris,
    adminAllowedEmails,
    metricsUrl: upstreams.metrics?.baseUrl,
    metricsApiKey: upstreams.metrics?.token,
    memberSignIn,
  },
  // Chat tools are served only when chat is configured.
  chat: chatClientFor(upstreams.chat, { maxWaitSeconds, maxFileBytes }),
});
// The idle timeout sits above the longest chat wait so waits are not cut.
const server = startHttpServer({ port, fetch: app.fetch, maxWaitSeconds });
console.log(`[mcp-server] listening on http://localhost:${server.port}`);
