import { describe, expect, test } from "bun:test";
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { createApp } from "../index.ts";
import snapshot from "../tools/registry.snapshot.json" with { type: "json" };
import { deriveSigningKey, SIGNING_KEY_VAR } from "./index.ts";

const PUBLIC = "https://mcp.example.com";
const REDIRECT = "http://localhost:5555/callback";
const SESSION_COOKIE = "sid=admin-session";

/** In-memory client-side OAuth state, as an MCP client such as Claude Code keeps it. */
class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;

  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: "e2e-test-client",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return "e2e-state";
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

describe("OAuth end to end with the MCP SDK client", () => {
  test("register, authorize as admin, token, then an authenticated tools/list", async () => {
    const meCookies: Array<string | null> = [];
    const fakeMetrics = (async (url: URL, init: RequestInit) => {
      expect(String(url)).toBe("http://metrics.test/metrics/me");
      meCookies.push(new Headers(init.headers).get("cookie"));
      return new Response(
        JSON.stringify({
          userId: "u1",
          email: "admin@x.test",
          isPlatformAdmin: true,
          accounts: [],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const app = createApp({
      oauth: {
        publicUrl: PUBLIC,
        signingKey: deriveSigningKey({
          [SIGNING_KEY_VAR]: "e2e-fixture-".repeat(4),
        }),
        metricsUrl: "http://metrics.test",
        adminAllowedEmails: ["admin@x.test"],
        fetch: fakeMetrics,
        log: () => {},
      },
    });
    // The SDK talks to the app in process: no sockets, no deployment.
    const appFetch = ((input: string | URL | Request, init?: RequestInit) =>
      app.request(
        input instanceof Request ? input : String(input),
        init,
      )) as typeof fetch;

    const provider = new MemoryProvider();
    const connect = (client: Client) =>
      client.connect(
        new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), {
          authProvider: provider,
          fetch: appFetch,
        }),
      );

    // 1. No token: the 401 challenge drives discovery + registration and
    //    hands the client an authorization URL.
    const first = new Client({ name: "e2e", version: "0.0.0" });
    await expect(connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(provider.info?.client_id).toBeTruthy();
    const authUrl = provider.authorizationUrl as URL;
    expect(authUrl.pathname).toBe("/mcp/oauth/authorize");

    // 2. The "browser": admin session cookie, consent page, Allow.
    const shown = await appFetch(authUrl, {
      headers: { cookie: SESSION_COOKIE },
    });
    expect(shown.status).toBe(200);
    const html = await shown.text();
    const binding = /name="binding" value="([0-9a-f]+)"/.exec(html)?.[1];
    expect(binding).toBeTruthy();
    const parked = (shown.headers.get("set-cookie") ?? "").split(";")[0];
    const allowed = await appFetch(`${PUBLIC}/mcp/oauth/consent`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE}; ${parked}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `decision=allow&binding=${binding}`,
    });
    expect(allowed.status).toBe(302);
    const callback = new URL(allowed.headers.get("location") as string);
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT);
    expect(callback.searchParams.get("state")).toBe("e2e-state");
    const code = callback.searchParams.get("code") as string;
    expect(code).toBeTruthy();
    expect(meCookies.every((c) => c?.includes(SESSION_COOKIE))).toBe(true);

    // 3. Token exchange through the SDK helper (PKCE verifier from step 1).
    const transport = new StreamableHTTPClientTransport(
      new URL(`${PUBLIC}/mcp`),
      { authProvider: provider, fetch: appFetch },
    );
    await transport.finishAuth(code);
    expect(provider.saved?.access_token).toBeTruthy();
    expect(provider.saved?.refresh_token).toBeTruthy();

    // 4. Authenticated tools/list lists exactly the registry tools.
    const client = new Client({ name: "e2e", version: "0.0.0" });
    await connect(client);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...snapshot].sort());
    await client.close();
  });
});
