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
import { fakeChatAdmin, fakeTime, rpc } from "../testing.ts";
import chatSnapshot from "../tools/chat/chat-registry.snapshot.json" with {
  type: "json",
};
import { CHAT_NEEDS_GRANT } from "../tools/chat/chat-tool-module.ts";
import snapshot from "../tools/registry.snapshot.json" with { type: "json" };
import {
  deriveSigningKey,
  SIGNING_KEY_VAR,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from "./index.ts";
import { signJwt } from "./jwt.ts";

const PUBLIC = "https://mcp.example.com";
const REDIRECT = "http://localhost:5555/callback";
const SESSION_COOKIE = "sid=admin-session";

/** In-memory client-side OAuth state, as an MCP client such as Claude Code keeps it. */
class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;

  constructor(readonly redirect: string = REDIRECT) {}

  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata() {
    return {
      client_name: "e2e-test-client",
      redirect_uris: [this.redirect],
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

const KEY = deriveSigningKey({ [SIGNING_KEY_VAR]: "e2e-fixture-".repeat(4) });
const AUD = `${PUBLIC}/mcp`;
const SERVICE_TOKEN = "service-token-fixture";
const EXTRA_REDIRECT = "https://tools.example.com/oauth/callback";
const SEND_ARGS = {
  agentId: "agent-1",
  title: "Release status",
  text: "Is the release blocked?",
  clientRequestId: "req-1",
};

const adminMe = (async () =>
  Response.json({
    userId: "u1",
    email: "admin@x.test",
    isPlatformAdmin: true,
    accounts: [],
  })) as unknown as typeof fetch;

/** App with chat configured against a stateful fake admin chat API. */
function chatApp(chatRedirectUris?: readonly string[]) {
  const time = fakeTime();
  const admin = fakeChatAdmin({
    now: time.now,
    replyAfterMs: 1000,
    client: { now: time.now, sleep: time.sleep },
  });
  const app = createApp({
    token: SERVICE_TOKEN,
    oauth: {
      publicUrl: PUBLIC,
      signingKey: KEY,
      metricsUrl: "http://metrics.test",
      adminAllowedEmails: ["admin@x.test"],
      extraRedirectUris: [EXTRA_REDIRECT],
      ...(chatRedirectUris ? { chatRedirectUris } : {}),
      fetch: adminMe,
      log: () => {},
    },
    chat: admin.chat,
  });
  const appFetch = ((input: string | URL | Request, init?: RequestInit) =>
    app.request(
      input instanceof Request ? input : String(input),
      init,
    )) as typeof fetch;
  return { app, admin, appFetch };
}

/** Full SDK sign-in for one redirect: returns the consent HTML and tokens. */
async function signIn(appFetch: typeof fetch, redirect: string) {
  const provider = new MemoryProvider(redirect);
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), {
      authProvider: provider,
      fetch: appFetch,
    });
  await expect(
    new Client({ name: "e2e", version: "0.0.0" }).connect(transport()),
  ).rejects.toBeInstanceOf(UnauthorizedError);
  const shown = await appFetch(provider.authorizationUrl as URL, {
    headers: { cookie: SESSION_COOKIE },
  });
  expect(shown.status).toBe(200);
  const html = await shown.text();
  const binding = /name="binding" value="([0-9a-f]+)"/.exec(html)?.[1];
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
  const code = new URL(
    allowed.headers.get("location") as string,
  ).searchParams.get("code") as string;
  await transport().finishAuth(code);
  const tokens = provider.saved as OAuthTokens;
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(transport());
  return { html, tokens, client };
}

const CHAT_WORDING = "send messages to agents as";

type App = ReturnType<typeof createApp>;
async function listNames(app: App, bearer: string) {
  const res = await rpc(
    app,
    1,
    "tools/list",
    {},
    {
      authorization: `Bearer ${bearer}`,
    },
  );
  if (res.status !== 200) return { status: res.status, names: [] };
  const body = (await res.json()) as { result: { tools: { name: string }[] } };
  return { status: 200, names: body.result.tools.map((t) => t.name) };
}
async function send(app: App, bearer: string) {
  const res = await rpc(
    app,
    2,
    "tools/call",
    { name: "chat_send", arguments: SEND_ARGS },
    { authorization: `Bearer ${bearer}` },
  );
  if (res.status !== 200) return { status: res.status };
  const body = (await res.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return {
    status: 200,
    isError: body.result.isError === true,
    text: body.result.content.map((c) => c.text).join(""),
  };
}

describe("chat grant on sign-in", () => {
  for (const redirect of [
    REDIRECT,
    "http://127.0.0.1:41000/callback",
    "https://claude.ai/api/mcp/auth_callback",
  ]) {
    test(`a chat-approved client (${new URL(redirect).host}) is told about chat and its token carries the grant`, async () => {
      const { admin, appFetch } = chatApp();
      const { html, tokens, client } = await signIn(appFetch, redirect);
      expect(html).toContain(CHAT_WORDING);
      expect(html).toContain("admin@x.test");
      expect(verifyAccessToken(KEY, tokens.access_token, AUD).chat).toBe(true);
      expect(
        verifyRefreshToken(KEY, tokens.refresh_token as string, AUD).chat,
      ).toBe(true);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(
        [...snapshot, ...chatSnapshot].sort(),
      );
      const r = await client.callTool({
        name: "chat_send",
        arguments: SEND_ARGS,
      });
      expect(r.isError).toBeUndefined();
      expect(admin.messages.size).toBe(1);
      await client.close();
    });
  }

  test("a client whose redirect comes only from the extra-redirect setting gets no grant", async () => {
    const { app, admin, appFetch } = chatApp();
    const { html, tokens, client } = await signIn(appFetch, EXTRA_REDIRECT);
    expect(html).not.toContain(CHAT_WORDING);
    expect(html).toContain("read-only");
    expect(verifyAccessToken(KEY, tokens.access_token, AUD).chat).toBe(false);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...snapshot].sort());
    const r = await send(app, tokens.access_token);
    expect(r).toMatchObject({ isError: true, text: CHAT_NEEDS_GRANT });
    expect(admin.messages.size).toBe(0);
    expect(admin.calls).toEqual([]);
    await client.close();
  });

  test("an extra redirect also listed for chat gets the grant", async () => {
    const { appFetch } = chatApp([EXTRA_REDIRECT]);
    const { html, tokens, client } = await signIn(appFetch, EXTRA_REDIRECT);
    expect(html).toContain(CHAT_WORDING);
    expect(verifyAccessToken(KEY, tokens.access_token, AUD).chat).toBe(true);
    await client.close();
  });

  test("refresh keeps the grant, and keeps its absence", async () => {
    const { app } = chatApp();
    const refresh = async (claims: { chat?: boolean }) => {
      const rt = signRefreshToken(KEY, {
        aud: AUD,
        sub: "u1",
        email: "admin@x.test",
        admin: true,
        ...claims,
      });
      const res = await app.request("/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=${rt}`,
      });
      const b = (await res.json()) as {
        access_token: string;
        refresh_token: string;
      };
      return [
        verifyAccessToken(KEY, b.access_token, AUD).chat,
        verifyRefreshToken(KEY, b.refresh_token, AUD).chat,
      ];
    };
    expect(await refresh({ chat: true })).toEqual([true, true]);
    expect(await refresh({})).toEqual([false, false]);
  });

  test("with chat not configured the consent page does not mention chat and no grant is issued", async () => {
    const app = createApp({
      oauth: {
        publicUrl: PUBLIC,
        signingKey: KEY,
        metricsUrl: "http://metrics.test",
        adminAllowedEmails: ["admin@x.test"],
        fetch: adminMe,
        log: () => {},
      },
    });
    const appFetch = ((input: string | URL | Request, init?: RequestInit) =>
      app.request(
        input instanceof Request ? input : String(input),
        init,
      )) as typeof fetch;
    const { html, tokens, client } = await signIn(appFetch, REDIRECT);
    expect(html).not.toContain(CHAT_WORDING);
    expect(verifyAccessToken(KEY, tokens.access_token, AUD).chat).toBe(false);
    await client.close();
  });
});

describe("tokens without the chat grant", () => {
  test("a pre-change token lists no chat tools and is refused on a chat call", async () => {
    const { app, admin } = chatApp();
    // A pre-change admin token: signed exactly as before, no chat claim.
    const iat = Math.floor(Date.now() / 1000);
    const oldPayload = {
      aud: AUD,
      sub: "u1",
      email: "admin@x.test",
      admin: true,
      tt: "access",
      iat,
      exp: iat + 3600,
    };
    const old = signJwt(KEY, oldPayload);
    const listed = await listNames(app, old);
    expect(listed.status).toBe(200);
    expect(listed.names.sort()).toEqual([...snapshot].sort());
    expect(await send(app, old)).toMatchObject({
      status: 200,
      isError: true,
      text: CHAT_NEEDS_GRANT,
    });
    const listing = (await (
      await app.request("/mcp/tools", {
        headers: { authorization: `Bearer ${old}` },
      })
    ).json()) as { tools: { name: string }[] };
    expect(listing.tools.map((t) => t.name).sort()).toEqual(
      [...snapshot].sort(),
    );
    expect(admin.messages.size).toBe(0);
    expect(admin.calls).toEqual([]);
  });
});

describe("agents cannot store a chat message", () => {
  test("no request as an agent key, agent token or the service token stores a message", async () => {
    const { app, admin } = chatApp();
    // Agent credentials are not MCP credentials: the server rejects them at
    // the bearer check. Values are made-up fixtures of each shape.
    for (const agentCredential of [
      "agent-key-fixture-0123456789abcdef",
      "agent-token.fixture.0123456789",
      signAccessToken(
        deriveSigningKey({
          [SIGNING_KEY_VAR]: "other-agent-signing-".repeat(3),
        }),
        {
          aud: AUD,
          sub: "agent-1",
          email: "agent@x.test",
          admin: true,
          chat: true,
        },
      ),
    ]) {
      expect((await send(app, agentCredential)).status).toBe(401);
      expect((await listNames(app, agentCredential)).status).toBe(401);
    }
    // The service token authenticates but holds no person and no grant.
    const listed = await listNames(app, SERVICE_TOKEN);
    expect(listed.names.some((n) => n.startsWith("chat_"))).toBe(false);
    const r = await send(app, SERVICE_TOKEN);
    expect(r).toMatchObject({ status: 200, isError: true });
    expect(admin.messages.size).toBe(0);
    expect(admin.calls).toEqual([]);
  });
});
