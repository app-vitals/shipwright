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
 * Inbound auth (TSM-2.6): this is the ONE place that reads
 * SHIPWRIGHT_MCP_SERVER_TOKEN from the environment. The service fails closed
 * — it refuses to start at all — if the token is unset, since exposing
 * mcp-server without inbound auth would let anyone who finds the URL proxy
 * authenticated reads of the upstream services (see auth.ts).
 *
 * Upstream config + start check: see config.ts and start-check.ts.
 *
 *   bun run mcp-server/src/main.ts
 */

import { ConfigError, loadConfig, loadExtraRedirectUris } from "./config.ts";
import { createApp } from "./index.ts";
import {
  deriveSigningKey,
  OAuthError,
  SIGNING_KEY_VAR,
} from "./oauth/index.ts";
import { runStartCheck } from "./start-check.ts";

const DEFAULT_PORT = 3010;

const token = process.env.SHIPWRIGHT_MCP_SERVER_TOKEN;
if (!token) {
  throw new Error(
    "SHIPWRIGHT_MCP_SERVER_TOKEN must be set — mcp-server refuses to start without inbound auth configured.",
  );
}

// Upstream credentials (SHIPWRIGHT_TASK_STORE_URL/TOKEN required;
// SHIPWRIGHT_METRICS_URL/API_KEY optional as a pair until the chart supplies
// them): fail fast (exit 78) naming any missing variable, then do one GET
// against each configured upstream (exit 1 on failure). A write-capable
// task-store token only logs a warning. Values are never logged (see config.ts
// / start-check.ts).
try {
  const upstreams = loadConfig(process.env);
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

// OAuth client registration is enabled only when the signing key is set; a
// set-but-invalid key (or extra redirect list) fails startup (exit 78).
let oauth: Parameters<typeof createApp>[0]["oauth"];
try {
  if (process.env[SIGNING_KEY_VAR]) {
    oauth = {
      signingKey: deriveSigningKey(process.env),
      extraRedirectUris: loadExtraRedirectUris(process.env),
    };
  }
} catch (err) {
  if (!(err instanceof ConfigError || err instanceof OAuthError)) throw err;
  console.error(`[mcp-server] ${err.message}`);
  process.exit(78);
}

const app = createApp({ token, oauth });
const server = Bun.serve({ port, fetch: app.fetch });
console.log(`[mcp-server] listening on http://localhost:${server.port}`);
