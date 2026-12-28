import { Hono } from "hono";
import { createMcpAuthMiddleware, getIdentity } from "./auth.ts";
import { mountMcpHttpTransport } from "./http-transport.ts";
import type { CreateMcpServerOptions } from "./mcp-server.ts";
import { createMcpServer } from "./mcp-server.ts";
import { createAuthorizeHandlers } from "./oauth/authorize.ts";
import {
  mountOAuthMetadata,
  resourceMetadataUrl,
  resourceUrl,
} from "./oauth/metadata.ts";
import { createRegistrationHandler } from "./oauth/register.ts";
import { createTokenHandler } from "./oauth/token.ts";
import { chatRegistry } from "./tools/chat/chat-registry.ts";
import { chatPersonFor } from "./tools/chat/chat-tool-module.ts";
import { registry } from "./tools/registry.ts";
import { isMember } from "./tools/tool-module.ts";

export interface CreateAppOptions extends CreateMcpServerOptions {
  /** Static service token accepted as a bearer credential (service identity). */
  token?: string;
  /**
   * OAuth on: public origin and derived signing key (see auth-config.ts),
   * plus optional extra exact-match redirect URIs for client registration.
   * When omitted, POST /mcp/oauth/register and /token answer 503.
   */
  oauth?: {
    publicUrl: string;
    signingKey: Buffer;
    extraRedirectUris?: readonly string[];
    /**
     * Extra exact-match redirect URIs that may receive the chat grant, beyond
     * Claude's hosted callback and loopback. An extra redirect URI not listed
     * here never receives it.
     */
    chatRedirectUris?: readonly string[];
    /**
     * Admin allow list checked on refresh (never logged). Unset means empty,
     * so every refresh is refused; main.ts refuses to start without it.
     */
    adminAllowedEmails?: readonly string[];
    /** Metrics service base URL, used to ask who a browser session belongs to. */
    metricsUrl?: string;
    /**
     * Metrics API key, used only by a member's refresh to re-check account
     * membership (GET /metrics/me?userId=). Never logged.
     */
    metricsApiKey?: string;
    /**
     * Account owners and members may sign in, limited to the chat tools
     * (SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN). Default off.
     */
    memberSignIn?: boolean;
    /** Injectable for tests. */
    fetch?: typeof fetch;
    now?: () => number;
    /** Token endpoint log sink (user id only); defaults to console.log. */
    log?: (line: string) => void;
  };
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

  // Authorize / resume / consent run in the user's browser, before any token
  // exists; identity comes from the admin session cookie via the metrics service.
  if (oauth) {
    const h = createAuthorizeHandlers({
      ...oauth,
      chatEnabled: serverOptions.chat !== undefined,
    });
    app.get("/mcp/oauth/authorize", h.authorize);
    app.get("/mcp/oauth/resume", h.resume);
    app.post("/mcp/oauth/consent", h.decide);
  }

  // The token endpoint is public like registration (clients hold no bearer yet);
  // it is gated by the signed code + PKCE or the signed refresh token.
  app.post(
    "/mcp/oauth/token",
    oauth
      ? createTokenHandler({
          ...oauth,
          adminAllowedEmails: oauth.adminAllowedEmails ?? [],
          chatEnabled: serverOptions.chat !== undefined,
        })
      : (c) =>
          c.json(
            {
              error: "temporarily_unavailable",
              error_description: "OAuth is not configured on this server.",
            },
            503,
            { "cache-control": "no-store" },
          ),
  );

  // Everything below this line requires a valid bearer token — this is the
  // ONLY inbound auth gate for the service (TSM-2.6). Without it, exposing
  // mcp-server on the network would let anyone who finds the URL proxy
  // authenticated reads of the upstream services via the tool handlers,
  // which attach the upstream bearer tokens on the way out.
  // The OAuth discovery documents stay unauthenticated: clients fetch them
  // before they hold any token.
  if (oauth) mountOAuthMetadata(app, oauth.publicUrl);

  app.use(
    "*",
    createMcpAuthMiddleware({
      serviceToken: token,
      oauth: oauth && {
        signingKey: oauth.signingKey,
        audience: resourceUrl(oauth.publicUrl),
        resourceMetadataUrl: resourceMetadataUrl(oauth.publicUrl),
        memberSignIn: oauth.memberSignIn === true,
      },
    }),
  );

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
    const identity = getIdentity(c);
    const tools = [
      // An account owner or member is listed the chat tools only.
      ...(isMember(identity) ? [] : (serverOptions.tools ?? registry)),
      ...(serverOptions.chat && chatPersonFor(identity)
        ? (serverOptions.chatTools ?? chatRegistry)
        : []),
    ];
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
