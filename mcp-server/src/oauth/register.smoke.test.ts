import { describe, expect, test } from "bun:test";
import { createApp } from "../index.ts";
import { deriveSigningKey, SIGNING_KEY_VAR, verifyClientId } from "./index.ts";
import { CLAUDE_HOSTED_CALLBACK } from "./redirect-allowlist.ts";

const key = deriveSigningKey({ [SIGNING_KEY_VAR]: "fixture-".repeat(6) });
const app = createApp({
  token: "inbound-token",
  oauth: {
    publicUrl: "https://mcp.example.com",
    signingKey: key,
    extraRedirectUris: ["https://extra.example/cb"],
  },
});

const post = (body: unknown, raw = false) =>
  app.request("/mcp/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });

describe("POST /mcp/oauth/register", () => {
  test("registers without bearer auth and returns a verifiable client_id", async () => {
    const uris = [CLAUDE_HOSTED_CALLBACK, "http://localhost:5555/callback"];
    const res = await post({ redirect_uris: uris });
    expect(res.status).toBe(201);
    const b = (await res.json()) as Record<string, unknown>;
    expect(b.redirect_uris).toEqual(uris);
    expect(b.token_endpoint_auth_method).toBe("none");
    expect(b.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(b.response_types).toEqual(["code"]);
    expect(verifyClientId(key, b.client_id as string).redirectUris).toEqual(
      uris,
    );
  });

  test("accepts configured extra URIs", async () => {
    expect(
      (await post({ redirect_uris: ["https://extra.example/cb"] })).status,
    ).toBe(201);
  });

  test("rejects a URI outside the allow list with RFC 7591 error", async () => {
    const res = await post({
      redirect_uris: [CLAUDE_HOSTED_CALLBACK, "https://evil.example/cb"],
    });
    expect(res.status).toBe(400);
    const b = (await res.json()) as Record<string, string>;
    expect(b.error).toBe("invalid_redirect_uri");
    expect(b.error_description).toBeTruthy();
    expect(JSON.stringify(b)).not.toContain("evil.example");
  });

  test("rejects malformed bodies and redirect_uris", async () => {
    const eleven = Array.from({ length: 11 }, () => CLAUDE_HOSTED_CALLBACK);
    for (const body of [
      {},
      { redirect_uris: [] },
      { redirect_uris: CLAUDE_HOSTED_CALLBACK },
      { redirect_uris: [1] },
      { redirect_uris: [null] },
      { redirect_uris: eleven },
      [],
      null,
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
    const res = await post("not json", true);
    expect(res.status).toBe(400);
  });

  test("answers 503 when OAuth is not configured", async () => {
    const bare = createApp({ token: "inbound-token" });
    const res = await bare.request("/mcp/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CLAUDE_HOSTED_CALLBACK] }),
    });
    expect(res.status).toBe(503);
  });

  test("other routes still require the bearer token", async () => {
    expect((await app.request("/mcp/tools")).status).toBe(401);
  });
});
