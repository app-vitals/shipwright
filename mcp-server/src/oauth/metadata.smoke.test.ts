import { describe, expect, test } from "bun:test";
import { createApp } from "../index.ts";
import { signAccessToken, deriveSigningKey } from "./index.ts";

const PUBLIC = "https://mcp.example.com";
const KEY = deriveSigningKey({ SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "k".repeat(40) });
const oauthApp = createApp({
  token: "svc-token",
  oauth: { publicUrl: PUBLIC, signingKey: KEY },
});
const tokenOnlyApp = createApp({ token: "svc-token" });

describe("OAuth metadata and 401 challenge", () => {
  test("/mcp with no credentials: 401 pointing at the resource metadata", async () => {
    const res = await oauthApp.request("/mcp", { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test("wrong token: invalid_token plus the metadata pointer", async () => {
    const res = await oauthApp.request("/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer nope" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    test(`${path} is public and names the resource and sole authorization server`, async () => {
      const res = await oauthApp.request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${PUBLIC}/mcp`,
        authorization_servers: [PUBLIC],
        bearer_methods_supported: ["header"],
      });
    });
  }

  test("authorization-server metadata lists endpoints, grants, S256 and auth method none", async () => {
    const res = await oauthApp.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}/mcp/oauth/authorize`,
      token_endpoint: `${PUBLIC}/mcp/oauth/token`,
      registration_endpoint: `${PUBLIC}/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  test("an OAuth access token for the resource is accepted; another audience is not", async () => {
    const claims = { sub: "u1", email: "a@example.com", admin: true };
    const good = signAccessToken(KEY, { ...claims, aud: `${PUBLIC}/mcp` });
    const bad = signAccessToken(KEY, { ...claims, aud: "https://other.example.com/mcp" });
    const ok = await oauthApp.request("/mcp/tools", { headers: { Authorization: `Bearer ${good}` } });
    expect(ok.status).toBe(200);
    const no = await oauthApp.request("/mcp/tools", { headers: { Authorization: `Bearer ${bad}` } });
    expect(no.status).toBe(401);
  });

  test("service token still works alongside OAuth", async () => {
    const res = await oauthApp.request("/mcp/tools", { headers: { Authorization: "Bearer svc-token" } });
    expect(res.status).toBe(200);
  });

  test("OAuth unset: no metadata documents, plain Bearer challenge, service token works", async () => {
    expect((await tokenOnlyApp.request("/.well-known/oauth-authorization-server")).status).toBe(401);
    const res = await tokenOnlyApp.request("/mcp", { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    const ok = await tokenOnlyApp.request("/mcp/tools", { headers: { Authorization: "Bearer svc-token" } });
    expect(ok.status).toBe(200);
  });
});
