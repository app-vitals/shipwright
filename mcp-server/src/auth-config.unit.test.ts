import { describe, expect, test } from "bun:test";
import { AuthConfigError, loadAuthConfig } from "./auth-config.ts";

const KEY = "k".repeat(40);
const URL_ = "https://mcp.example.com/";

describe("loadAuthConfig", () => {
  test("service token only: no oauth", () => {
    const c = loadAuthConfig({ SHIPWRIGHT_MCP_SERVER_TOKEN: "t" });
    expect(c.serviceToken).toBe("t");
    expect(c.oauth).toBeUndefined();
  });

  test("public url + signing key: oauth on, origin normalised, no service token", () => {
    const c = loadAuthConfig({
      SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: URL_,
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: KEY,
    });
    expect(c.serviceToken).toBeUndefined();
    expect(c.oauth?.publicUrl).toBe("https://mcp.example.com");
    expect(c.oauth?.signingKey.length).toBe(32);
  });

  test("both credentials may be configured together", () => {
    const c = loadAuthConfig({
      SHIPWRIGHT_MCP_SERVER_TOKEN: "t",
      SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: URL_,
      SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: KEY,
    });
    expect(c.serviceToken).toBe("t");
    expect(c.oauth).toBeDefined();
  });

  test("nothing configured refuses to start", () => {
    expect(() => loadAuthConfig({})).toThrow(AuthConfigError);
    expect(() => loadAuthConfig({ SHIPWRIGHT_MCP_SERVER_TOKEN: "  " })).toThrow(
      "refuses to start without inbound auth",
    );
  });

  test("public url without signing key names the missing variable", () => {
    expect(() =>
      loadAuthConfig({
        SHIPWRIGHT_MCP_SERVER_TOKEN: "t",
        SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: URL_,
      }),
    ).toThrow("SHIPWRIGHT_MCP_SERVER_SIGNING_KEY must be set too");
  });

  test("signing key without public url names the missing variable", () => {
    expect(() =>
      loadAuthConfig({ SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: KEY }),
    ).toThrow("SHIPWRIGHT_MCP_SERVER_PUBLIC_URL must be set too");
  });

  test("rejects a bad url and a short key without echoing values", () => {
    expect(() =>
      loadAuthConfig({
        SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: "not a url",
        SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: KEY,
      }),
    ).toThrow("valid absolute URL");
    expect(() =>
      loadAuthConfig({
        SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: URL_,
        SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "short-secret",
      }),
    ).toThrow(/at least 32/);
    try {
      loadAuthConfig({
        SHIPWRIGHT_MCP_SERVER_PUBLIC_URL: URL_,
        SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "short-secret",
      });
    } catch (e) {
      expect(String(e)).not.toContain("short-secret");
    }
  });
});
