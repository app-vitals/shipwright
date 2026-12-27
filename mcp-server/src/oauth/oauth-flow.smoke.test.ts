import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { MEMBER_READ_TOOL_REFUSED } from "../mcp-server.ts";
import { fakeChatAdmin, fakeContext, fakeTime, rpc } from "../testing.ts";
import chatSnapshot from "../tools/chat/chat-registry.snapshot.json" with {
  type: "json",
};
import { CHAT_NEEDS_GRANT } from "../tools/chat/chat-tool-module.ts";
import snapshot from "../tools/registry.snapshot.json" with { type: "json" };
import {
  deriveSigningKey,
  SIGNING_KEY_VAR,
  signAccessToken,
  signAuthCode,
  signClientId,
  signRefreshToken,
  verifyAccessToken,
  verifyAuthCode,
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

// ---------------------------------------------------------------------------
// Sign-in for account owners and members (chat only, behind a setting)
// ---------------------------------------------------------------------------

const MEMBER = { userId: "m1", email: "member@x.test" };
const METRICS_KEY = "metrics-key-fixture-0123456789";
const ACCOUNT = { id: "acct-1", name: "Example Co" };

type Membership =
  | "member"
  | "removed"
  | "unknown"
  | "down"
  | "garbled"
  | "mismatch"
  | "ignored"
  | "error"
  | "redirect";

interface MemberState {
  /** Accounts the browser session's /metrics/me answer lists. */
  sessionAccounts: unknown[];
  /** Answer of the API-key membership check (GET /metrics/me?userId=). */
  membership: Membership;
  sessionAdmin: boolean;
  /** false: the browser session's /metrics/me answers 401 (not signed in). */
  signedIn: boolean;
}

/** App with chat configured and a fake metrics service answering both forms of /metrics/me. */
function memberApp(
  opts: {
    memberSignIn?: boolean;
    chat?: boolean;
    metricsApiKey?: string | null;
    state?: Partial<MemberState>;
  } = {},
) {
  const state: MemberState = {
    sessionAccounts: [ACCOUNT],
    membership: "member",
    sessionAdmin: false,
    signedIn: true,
    ...opts.state,
  };
  const membershipCalls: { url: URL; init: RequestInit }[] = [];
  const upstreamCalls: string[] = [];
  const logs: string[] = [];
  const metricsFetch = (async (input: URL, init: RequestInit) => {
    const url = new URL(String(input));
    if (!url.searchParams.has("userId")) {
      if (!state.signedIn) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      return Response.json({
        userId: state.sessionAdmin ? "u1" : MEMBER.userId,
        email: state.sessionAdmin ? "admin@x.test" : MEMBER.email,
        isPlatformAdmin: state.sessionAdmin,
        accounts: state.sessionAccounts,
      });
    }
    membershipCalls.push({ url, init });
    const asked = url.searchParams.get("userId");
    const me = (o: Record<string, unknown> = {}) =>
      Response.json({
        userId: asked,
        email: MEMBER.email,
        isPlatformAdmin: false,
        accounts: [ACCOUNT],
        ...o,
      });
    switch (state.membership) {
      case "member":
        return me();
      case "removed":
        return me({ accounts: [] });
      case "unknown":
        return Response.json({ error: "Unknown user" }, { status: 404 });
      case "down":
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "garbled":
        return new Response("<html>oops</html>", { status: 200 });
      case "mismatch":
        return me({ userId: "someone-else" });
      case "ignored":
        // An answer that ignored ?userId=: no identity and every account.
        return me({
          userId: null,
          email: null,
          accounts: [ACCOUNT, { id: "acct-2", name: "Other" }],
        });
      case "error":
        return Response.json({ error: "boom" }, { status: 500 });
      case "redirect":
        return new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.example.com/" },
        });
    }
  }) as unknown as typeof fetch;
  const time = fakeTime();
  const admin = fakeChatAdmin({
    now: time.now,
    replyAfterMs: 1000,
    client: { now: time.now, sleep: time.sleep },
  });
  const readFetch = (async (input: string) => {
    upstreamCalls.push(String(input));
    return Response.json({});
  }) as unknown as typeof fetch;
  const app = createApp({
    token: SERVICE_TOKEN,
    oauth: {
      publicUrl: PUBLIC,
      signingKey: KEY,
      metricsUrl: "http://metrics.test",
      ...(opts.metricsApiKey === null
        ? {}
        : { metricsApiKey: opts.metricsApiKey ?? METRICS_KEY }),
      adminAllowedEmails: ["admin@x.test"],
      extraRedirectUris: [EXTRA_REDIRECT],
      ...(opts.memberSignIn === undefined
        ? {}
        : { memberSignIn: opts.memberSignIn }),
      fetch: metricsFetch,
      log: (l: string) => logs.push(l),
    },
    ...(opts.chat === false ? {} : { chat: admin.chat }),
    context: fakeContext(readFetch),
  });
  const appFetch = ((input: string | URL | Request, init?: RequestInit) =>
    app.request(
      input instanceof Request ? input : String(input),
      init,
    )) as typeof fetch;
  return { app, appFetch, admin, state, membershipCalls, upstreamCalls, logs };
}

/** GET /authorize for a pre-registered client, with the session cookie. */
async function authorizeAs(appFetch: typeof fetch, redirect: string) {
  const challenge = "A".repeat(43);
  const q = new URLSearchParams({
    response_type: "code",
    client_id: signClientId(KEY, [redirect]),
    redirect_uri: redirect,
    state: "st",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return appFetch(`${PUBLIC}/mcp/oauth/authorize?${q}`, {
    headers: { cookie: SESSION_COOKIE },
  });
}

const memberClaims = (o: Record<string, unknown> = {}) => ({
  aud: AUD,
  sub: MEMBER.userId,
  email: MEMBER.email,
  admin: false,
  chat: true,
  ...o,
});

async function refreshWith(app: App, refreshToken: string) {
  const res = await app.request("/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=refresh_token&refresh_token=${refreshToken}`,
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, string>,
  };
}

const REFUSAL = "Only platform administrators";

describe("member sign-in with the setting off", () => {
  test("a member is refused at sign-in exactly as today, by default and when set to false", async () => {
    for (const memberSignIn of [undefined, false]) {
      const { appFetch } = memberApp({ memberSignIn });
      const res = await authorizeAs(appFetch, REDIRECT);
      expect(res.status).toBe(403);
      const html = await res.text();
      expect(html).toContain(
        "Only platform administrators can connect to this server. No access was granted.",
      );
      expect(res.headers.get("location")).toBeNull();
    }
  });

  test("a member code is refused at the token endpoint", async () => {
    const { app } = memberApp({ memberSignIn: false });
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const code = signAuthCode(KEY, {
      userId: MEMBER.userId,
      email: MEMBER.email,
      admin: false,
      clientId: signClientId(KEY, [REDIRECT]),
      redirectUri: REDIRECT,
      codeChallenge: challenge,
      chat: true,
    });
    const res = await app.request("/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: signClientId(KEY, [REDIRECT]),
        code_verifier: verifier,
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });

  test("a member access token is rejected once the setting is off", async () => {
    const token = signAccessToken(KEY, memberClaims());
    const on = memberApp({ memberSignIn: true });
    expect((await listNames(on.app, token)).status).toBe(200);
    const off = memberApp({ memberSignIn: false });
    const listed = await listNames(off.app, token);
    expect(listed.status).toBe(401);
    expect((await send(off.app, token)).status).toBe(401);
    const res = await off.app.request("/mcp/tools", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
    expect(off.admin.calls).toEqual([]);
  });

  test("a member refresh is refused without any upstream call", async () => {
    const { app, membershipCalls } = memberApp({ memberSignIn: false });
    const r = await refreshWith(app, signRefreshToken(KEY, memberClaims()));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("invalid_grant");
    expect(membershipCalls).toEqual([]);
  });
});

describe("member sign-in with the setting on", () => {
  test("consent -> code -> token -> chat-only tools; read tools refused; whoami not admin", async () => {
    const { app, appFetch, admin, upstreamCalls } = memberApp({
      memberSignIn: true,
    });
    const { html, tokens, client } = await signIn(appFetch, REDIRECT);

    // The consent page says what it can do: chat as the person, nothing else.
    expect(html).toContain(CHAT_WORDING);
    expect(html).toContain(MEMBER.email);
    expect(html).not.toContain("read Shipwright metrics");
    expect(html).not.toContain("task data");
    expect(html).not.toContain(REFUSAL);

    // Codes and tokens carry the real admin status.
    const access = verifyAccessToken(KEY, tokens.access_token, AUD);
    expect(access).toMatchObject({
      userId: MEMBER.userId,
      admin: false,
      chat: true,
    });
    expect(
      verifyRefreshToken(KEY, tokens.refresh_token as string, AUD).admin,
    ).toBe(false);

    // Only chat tools are listed, whoami included in none.
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...chatSnapshot].sort());
    const listing = (await (
      await app.request("/mcp/tools", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })
    ).json()) as { tools: { name: string }[] };
    expect(listing.tools.map((t) => t.name).sort()).toEqual(
      [...chatSnapshot].sort(),
    );

    // Every read tool is refused, before input parsing and any upstream read.
    for (const name of snapshot.filter((n) => n !== "whoami")) {
      const r = (await client.callTool({
        name,
        arguments: { definitely_not_an_input: 1 },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError).toBe(true);
      expect(r.content[0]?.text).toBe(MEMBER_READ_TOOL_REFUSED);
    }

    // whoami answers with the real admin status and reads nothing upstream.
    const who = (await client.callTool({
      name: "whoami",
      arguments: {},
    })) as { isError?: boolean; content: { text: string }[] };
    expect(who.isError).toBeUndefined();
    const body = JSON.parse(who.content[0]?.text as string);
    expect(body.data).toMatchObject({
      email: MEMBER.email,
      isAdmin: false,
      accounts: null,
      optionalData: { qualityMetrics: null, oneShotEvidence: null },
    });
    expect(body.notes.join(" ")).toContain("chat");
    expect(upstreamCalls).toEqual([]);

    // Chat works for them.
    const sent = await client.callTool({
      name: "chat_send",
      arguments: SEND_ARGS,
    });
    expect(sent.isError).toBeUndefined();
    expect(admin.messages.size).toBe(1);
    await client.close();
  });

  test("an admin keeps the read tools, chat and isAdmin true with the setting on", async () => {
    const { appFetch, upstreamCalls } = memberApp({
      memberSignIn: true,
      state: { sessionAdmin: true },
    });
    const { html, tokens, client } = await signIn(appFetch, REDIRECT);
    expect(html).toContain("read Shipwright metrics");
    expect(verifyAccessToken(KEY, tokens.access_token, AUD).admin).toBe(true);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...snapshot, ...chatSnapshot].sort(),
    );
    const who = (await client.callTool({
      name: "whoami",
      arguments: {},
    })) as { content: { text: string }[] };
    expect(JSON.parse(who.content[0]?.text as string).data.isAdmin).toBe(true);
    expect(upstreamCalls.length).toBeGreaterThan(0);
    await client.close();
  });

  test("a person with no account membership is refused", async () => {
    const { appFetch } = memberApp({
      memberSignIn: true,
      state: { sessionAccounts: [] },
    });
    const res = await authorizeAs(appFetch, REDIRECT);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("No access was granted");
  });

  test("a member is refused for a redirect address that is not chat-approved", async () => {
    const { appFetch } = memberApp({ memberSignIn: true });
    const res = await authorizeAs(appFetch, EXTRA_REDIRECT);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("No access was granted");
  });

  test("a member parked with no session is admitted at /resume after signing in", async () => {
    const { appFetch, state } = memberApp({
      memberSignIn: true,
      state: { signedIn: false },
    });
    const first = await authorizeAs(appFetch, REDIRECT);
    expect(first.status).toBe(302);
    const parked = (first.headers.get("set-cookie") ?? "").split(";")[0];
    state.signedIn = true;
    const cookie = `${SESSION_COOKIE}; ${parked}`;
    const resumed = await appFetch(`${PUBLIC}/mcp/oauth/resume`, {
      headers: { cookie },
    });
    expect(resumed.status).toBe(200);
    const html = await resumed.text();
    expect(html).toContain("It can only chat");
    expect(html).toContain(CHAT_WORDING);
    expect(html).toContain(MEMBER.email);
    expect(html).not.toContain("read Shipwright metrics");
    expect(html).not.toContain(REFUSAL);

    const binding = /name="binding" value="([0-9a-f]+)"/.exec(html)?.[1];
    const allowed = await appFetch(`${PUBLIC}/mcp/oauth/consent`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `decision=allow&binding=${binding}`,
    });
    expect(allowed.status).toBe(302);
    const code = new URL(
      allowed.headers.get("location") as string,
    ).searchParams.get("code") as string;
    expect(verifyAuthCode(KEY, code)).toMatchObject({
      userId: MEMBER.userId,
      admin: false,
      chat: true,
    });
  });

  test("a person with no account membership parked with no session is refused at /resume", async () => {
    const { appFetch, state } = memberApp({
      memberSignIn: true,
      state: { signedIn: false, sessionAccounts: [] },
    });
    const first = await authorizeAs(appFetch, REDIRECT);
    expect(first.status).toBe(302);
    const parked = (first.headers.get("set-cookie") ?? "").split(";")[0];
    state.signedIn = true;
    const resumed = await appFetch(`${PUBLIC}/mcp/oauth/resume`, {
      headers: { cookie: `${SESSION_COOKIE}; ${parked}` },
    });
    expect(resumed.status).toBe(403);
    expect(await resumed.text()).toContain("No access was granted");
  });

  test("a member is refused when chat is not configured", async () => {
    const { appFetch } = memberApp({ memberSignIn: true, chat: false });
    const res = await authorizeAs(appFetch, REDIRECT);
    expect(res.status).toBe(403);
  });

  test("a member code without the chat grant is refused at the token endpoint", async () => {
    const { app } = memberApp({ memberSignIn: true });
    const verifier = "w".repeat(43);
    const clientId = signClientId(KEY, [REDIRECT]);
    const exchange = async (chat: boolean) => {
      const code = signAuthCode(KEY, {
        userId: MEMBER.userId,
        email: MEMBER.email,
        admin: false,
        clientId,
        redirectUri: REDIRECT,
        codeChallenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        chat,
      });
      return app.request("/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT,
          client_id: clientId,
          code_verifier: verifier,
        }).toString(),
      });
    };
    expect((await exchange(false)).status).toBe(400);
    const ok = await exchange(true);
    expect(ok.status).toBe(200);
    const b = (await ok.json()) as { access_token: string };
    expect(verifyAccessToken(KEY, b.access_token, AUD)).toMatchObject({
      admin: false,
      chat: true,
    });
  });

  test("a member code for a redirect that is no longer chat-approved is refused", async () => {
    const { app } = memberApp({ memberSignIn: true });
    const verifier = "z".repeat(43);
    const clientId = signClientId(KEY, [EXTRA_REDIRECT]);
    const code = signAuthCode(KEY, {
      userId: MEMBER.userId,
      email: MEMBER.email,
      admin: false,
      clientId,
      redirectUri: EXTRA_REDIRECT,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      chat: true,
    });
    const res = await app.request("/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: EXTRA_REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(res.status).toBe(400);
  });
});

describe("member refresh", () => {
  test("a member refresh re-checks membership through the metrics identity route", async () => {
    const { app, membershipCalls, logs } = memberApp({ memberSignIn: true });
    const r = await refreshWith(app, signRefreshToken(KEY, memberClaims()));
    expect(r.status).toBe(200);
    expect(verifyAccessToken(KEY, r.body.access_token as string, AUD)).toEqual({
      aud: AUD,
      userId: MEMBER.userId,
      email: MEMBER.email,
      admin: false,
      chat: true,
    });
    expect(membershipCalls).toHaveLength(1);
    const call = membershipCalls[0] as { url: URL; init: RequestInit };
    expect(`${call.url.origin}${call.url.pathname}`).toBe(
      "http://metrics.test/metrics/me",
    );
    expect(call.url.searchParams.get("userId")).toBe(MEMBER.userId);
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      `Bearer ${METRICS_KEY}`,
    );
    expect(new Headers(call.init.headers).get("cookie")).toBeNull();
    expect(call.init.redirect).toBe("manual");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    const all = logs.join("\n");
    expect(all).toContain(`user=${MEMBER.userId}`);
    for (const secret of [METRICS_KEY, MEMBER.email, r.body.access_token]) {
      expect(all).not.toContain(secret);
    }
  });

  for (const membership of ["removed", "unknown"] as const) {
    test(`a member refresh is refused (invalid_grant) after membership removal (${membership})`, async () => {
      const { app } = memberApp({
        memberSignIn: true,
        state: { membership },
      });
      const r = await refreshWith(app, signRefreshToken(KEY, memberClaims()));
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("invalid_grant");
      expect(JSON.stringify(r.body)).not.toContain(MEMBER.email);
    });
  }

  for (const membership of [
    "down",
    "garbled",
    "mismatch",
    "ignored",
    "error",
    "redirect",
  ] as const) {
    test(`a member refresh is refused with 503 temporarily_unavailable when the check is unavailable (${membership})`, async () => {
      const { app, logs } = memberApp({
        memberSignIn: true,
        state: { membership },
      });
      const res = await app.request("/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=${signRefreshToken(KEY, memberClaims())}`,
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const b = (await res.json()) as Record<string, string>;
      expect(b.error).toBe("temporarily_unavailable");
      expect(b.access_token).toBeUndefined();
      const text = JSON.stringify(b) + logs.join("\n");
      expect(text).not.toContain(METRICS_KEY);
      expect(text).not.toContain(MEMBER.email);
    });
  }

  test("a member refresh is refused with 503 when the metrics API key is not configured", async () => {
    const { app, membershipCalls } = memberApp({
      memberSignIn: true,
      metricsApiKey: null,
    });
    const r = await refreshWith(app, signRefreshToken(KEY, memberClaims()));
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("temporarily_unavailable");
    expect(membershipCalls).toEqual([]);
  });

  test("a member refresh token without the chat grant is refused without an upstream call", async () => {
    const { app, membershipCalls } = memberApp({ memberSignIn: true });
    const r = await refreshWith(
      app,
      signRefreshToken(KEY, memberClaims({ chat: false })),
    );
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("invalid_grant");
    expect(membershipCalls).toEqual([]);
  });

  test("an admin refresh makes no upstream call, with the setting on", async () => {
    const { app, membershipCalls } = memberApp({ memberSignIn: true });
    const r = await refreshWith(
      app,
      signRefreshToken(KEY, {
        aud: AUD,
        sub: "u1",
        email: "admin@x.test",
        admin: true,
        chat: true,
      }),
    );
    expect(r.status).toBe(200);
    expect(
      verifyAccessToken(KEY, r.body.access_token as string, AUD).admin,
    ).toBe(true);
    expect(membershipCalls).toEqual([]);
  });
});
