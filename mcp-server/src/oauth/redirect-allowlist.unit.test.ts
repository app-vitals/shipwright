import { describe, expect, test } from "bun:test";
import {
  CLAUDE_HOSTED_CALLBACK,
  createChatRedirectAllowlist,
  createRedirectAllowlist,
} from "./redirect-allowlist.ts";

describe("redirect allow list", () => {
  const allowed = createRedirectAllowlist();

  test("allows Claude's hosted callback and loopback on any port", () => {
    for (const u of [
      CLAUDE_HOSTED_CALLBACK,
      "http://localhost/callback",
      "http://127.0.0.1/callback",
      "http://localhost:53682/callback",
      "http://127.0.0.1:8080/callback",
    ]) {
      expect(allowed(u)).toBe(true);
    }
  });

  test("rejects everything else", () => {
    for (const u of [
      "",
      "https://evil.example/callback",
      "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "https://claude.ai/api/mcp/auth_callback#f",
      "http://claude.ai/api/mcp/auth_callback",
      "https://localhost/callback",
      "http://localhost/other",
      "http://localhost/callback/",
      "http://localhost/callback?x=1",
      "http://localhost/callback#f",
      "http://localhost:80/callback?",
      "http://user@localhost/callback",
      "http://localhost@evil.example/callback",
      "http://localhost.evil.example/callback",
      "http://localhost:0/callback",
      "http://localhost:65536/callback",
      "http://localhost:abc/callback",
      "http://[::1]/callback",
      "http://0.0.0.0/callback",
      "http://127.0.0.2/callback",
    ]) {
      expect(allowed(u)).toBe(false);
    }
  });

  test("extra URIs are exact-match additions", () => {
    const a = createRedirectAllowlist(["https://app.example/cb"]);
    expect(a("https://app.example/cb")).toBe(true);
    expect(a("https://app.example/cb2")).toBe(false);
    expect(a(CLAUDE_HOSTED_CALLBACK)).toBe(true);
  });
});

describe("chat-approved redirect list", () => {
  test("defaults to Claude's hosted callback and loopback", () => {
    const chat = createChatRedirectAllowlist();
    expect(chat(CLAUDE_HOSTED_CALLBACK)).toBe(true);
    expect(chat("http://localhost:53682/callback")).toBe(true);
    expect(chat("http://127.0.0.1/callback")).toBe(true);
    expect(chat("https://evil.example/callback")).toBe(false);
    expect(chat("http://localhost/other")).toBe(false);
  });

  test("an extra redirect URI is not chat-approved unless also listed for chat", () => {
    const extra = "https://app.example/cb";
    expect(createRedirectAllowlist([extra])(extra)).toBe(true);
    expect(createChatRedirectAllowlist()(extra)).toBe(false);
    expect(createChatRedirectAllowlist([extra])(extra)).toBe(true);
    expect(
      createChatRedirectAllowlist([extra])("https://app.example/cb2"),
    ).toBe(false);
  });
});
