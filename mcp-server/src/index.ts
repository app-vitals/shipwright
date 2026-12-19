import { Hono } from "hono";
import { createBearerAuthMiddleware } from "./auth.ts";
import { mountMcpHttpTransport } from "./http-transport.ts";
import type { CreateMcpServerOptions } from "./mcp-server.ts";
import { createMcpServer } from "./mcp-server.ts";
import { createRegistrationHandler } from "./oauth/register.ts";
import { registry } from "./tools/registry.ts";

export interface CreateAppOptions extends CreateMcpServerOptions {
  /** Inbound bearer token required on every request past /health. */
  token: string;
  /**
   * OAuth client registration. When omitted (signing key not configured),
   * POST /mcp/oauth/register answers 503 instead of registering anything.
   */
  oauth?: { signingKey: Buffer; extraRedirectUris?: readonly string[] };
}

/**
 * Build the mcp-server Hono app.
 *
 * A factory (rather than a module-level singleton) so tests can inject a
 * fixed test token without polluting `process.env` — see main.ts, which is
 * the one place that reads SHIPWRIGHT_MCP_SERVER_TOKEN and fails closed if
 * it's unset.
 */
export function createApp(options: CreateAppOptions): Hono {
  const { token, oauth, ...serverOptions } = options;
  const app = new Hono();

  // /health stays unauthenticated (before the auth middleware, registration
  // order matters here) so k8s liveness/readiness probes keep working.
  app.get("/health", (c) => {
    return c.json({ status: "ok" });
  });

  // RFC 7591 dynamic client registration is public by design (clients have no
  // credentials yet); it is gated by the redirect allow list, not a bearer.
  app.post(
    "/mcp/oauth/register",
    oauth
      ? createRegistrationHandler(oauth)
      : (c) =>
          c.json(
            {
              error: "temporarily_unavailable",
              error_description: "OAuth is not configured on this server.",
            },
            503,
          ),
  );

  // Everything below this line requires a valid bearer token — this is the
  // ONLY inbound auth gate for the service (TSM-2.6). Without it, exposing
  // mcp-server on the network would let anyone who finds the URL proxy
  // authenticated reads of the upstream services via the tool handlers,
  // which attach the upstream bearer tokens on the way out.
  app.use("*", createBearerAuthMiddleware(token));

  // The MCP protocol over Streamable HTTP — POST/GET/DELETE on /mcp, per the
  // MCP spec. Remote clients (e.g. Claude Desktop custom connectors) use this.
  mountMcpHttpTransport(app, serverOptions);

  // Lightweight discovery route: lists the MCP tools this server exposes.
  // The MCP protocol itself is served over a transport (stdio / Streamable HTTP /
  // in-memory) via `createMcpServer()`; this endpoint is a convenience for humans.
  //
  // DECISION (TSM-2.6): this route IS gated by the same auth middleware above,
  // even though it only returns static tool name/description metadata (no
  // upstream calls). Leaving discovery open would let an
  // unauthenticated caller enumerate this server's capabilities before ever
  // presenting a token — unnecessary reconnaissance surface for a service that
  // otherwise requires auth for everything past /health.
  app.get("/mcp/tools", (c) => {
    const tools = serverOptions.tools ?? registry;
    return c.json({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
      })),
    });
  });

  return app;
}

export { createMcpServer };
