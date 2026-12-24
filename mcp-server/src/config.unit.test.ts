import { describe, expect, test } from "bun:test";
import {
  CHAT_UPSTREAM_VARS,
  ConfigError,
  loadAdminAllowedEmails,
  loadChatConfig,
  loadConfig,
  loadExtraRedirectUris,
  METRICS_UPSTREAM_VARS,
  REQUIRED_UPSTREAM_VARS,
} from "./config.ts";

const FULL = {
  SHIPWRIGHT_TASK_STORE_URL: "http://task-store.internal:3002",
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-secret-token",
  SHIPWRIGHT_METRICS_URL: "http://metrics.internal:3001",
  SHIPWRIGHT_METRICS_API_KEY: "metrics-secret-key",
};

describe("loadConfig", () => {
  test("reads all four upstream variables", () => {
    expect(loadConfig(FULL)).toEqual({
      taskStore: {
        baseUrl: FULL.SHIPWRIGHT_TASK_STORE_URL,
        token: "ts-secret-token",
      },
      metrics: {
        baseUrl: FULL.SHIPWRIGHT_METRICS_URL,
        token: "metrics-secret-key",
      },
    });
  });

  test("metrics is optional as a pair: neither set leaves it undefined", () => {
    for (const value of [undefined, "", "   "]) {
      const config = loadConfig({
        ...FULL,
        SHIPWRIGHT_METRICS_URL: value,
        SHIPWRIGHT_METRICS_API_KEY: value,
      });
      expect(config.metrics).toBeUndefined();
      expect(config.taskStore.token).toBe("ts-secret-token");
    }
  });

  for (const name of [...REQUIRED_UPSTREAM_VARS, ...METRICS_UPSTREAM_VARS]) {
    test(`names ${name} when it is missing or blank`, () => {
      for (const value of [undefined, "", "   "]) {
        const env: Record<string, string | undefined> = {
          ...FULL,
          [name]: value,
        };
        expect(() => loadConfig(env)).toThrow(ConfigError);
        try {
          loadConfig(env);
        } catch (e) {
          expect((e as Error).message).toContain(name);
        }
      }
    });
  }

  test("names every missing variable and never echoes values", () => {
    try {
      loadConfig({
        SHIPWRIGHT_TASK_STORE_TOKEN: "ts-secret-token",
        SHIPWRIGHT_METRICS_API_KEY: "metrics-secret-key",
      });
      throw new Error("expected throw");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("SHIPWRIGHT_TASK_STORE_URL");
      expect(msg).toContain("SHIPWRIGHT_METRICS_URL");
      expect(msg).not.toContain("SHIPWRIGHT_METRICS_API_KEY");
      expect(msg).not.toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
      expect(msg).not.toContain("ts-secret-token");
      expect(msg).not.toContain("metrics-secret-key");
    }
  });

  test("rejects a malformed URL without echoing it", () => {
    try {
      loadConfig({ ...FULL, SHIPWRIGHT_METRICS_URL: "not a url?k=hunter2" });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).toContain("SHIPWRIGHT_METRICS_URL");
      expect((e as Error).message).not.toContain("hunter2");
    }
  });
});

describe("loadExtraRedirectUris", () => {
  const V = "SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS";
  test("unset or blank is empty; list is split and trimmed", () => {
    expect(loadExtraRedirectUris({})).toEqual([]);
    expect(loadExtraRedirectUris({ [V]: "  " })).toEqual([]);
    expect(
      loadExtraRedirectUris({
        [V]: "https://a.example/cb, https://b.example/cb,",
      }),
    ).toEqual(["https://a.example/cb", "https://b.example/cb"]);
  });
  test("rejects non-https, credentials, fragments, junk without echoing values", () => {
    for (const bad of [
      "http://a.example/cb",
      "not a url",
      "https://u:p@a.example/cb",
      "https://a.example/cb#f",
      "https://a.example/cb#",
    ]) {
      try {
        loadExtraRedirectUris({ [V]: bad });
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).toContain(V);
        expect((e as Error).message).not.toContain(bad);
      }
    }
  });
});

describe("loadAdminAllowedEmails", () => {
  const V = "SHIPWRIGHT_ADMIN_ALLOWED_EMAILS";
  test("splits, trims, lowercases and drops empty entries", () => {
    expect(
      loadAdminAllowedEmails({ [V]: " A@X.test, ,b@y.test ,, C@Z.test " }),
    ).toEqual(["a@x.test", "b@y.test", "c@z.test"]);
  });
  test("unset, blank or only separators is a ConfigError naming only the variable", () => {
    for (const raw of [undefined, "", "  ", " , ,"]) {
      try {
        loadAdminAllowedEmails({ [V]: raw });
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).toContain(V);
      }
    }
  });
});

describe("loadChatConfig", () => {
  const CHAT = {
    SHIPWRIGHT_MCP_SERVER_ADMIN_URL: "http://admin.internal:3000",
    SHIPWRIGHT_MCP_SERVER_CHAT_KEY: "chat-secret-key",
  };

  test("both unset (or blank) means chat is not configured", () => {
    expect(loadChatConfig({})).toBeUndefined();
    expect(
      loadChatConfig({
        SHIPWRIGHT_MCP_SERVER_ADMIN_URL: " ",
        SHIPWRIGHT_MCP_SERVER_CHAT_KEY: "",
      }),
    ).toBeUndefined();
    expect(loadConfig(FULL).chat).toBeUndefined();
  });

  test("both set: admin URL and chat key, also through loadConfig", () => {
    const expected = {
      baseUrl: CHAT.SHIPWRIGHT_MCP_SERVER_ADMIN_URL,
      token: "chat-secret-key",
    };
    expect(loadChatConfig(CHAT)).toEqual(expected);
    expect(loadConfig({ ...FULL, ...CHAT }).chat).toEqual(expected);
  });

  for (const name of CHAT_UPSTREAM_VARS) {
    test(`only one set is an error naming ${name}, never a value`, () => {
      const env = { ...FULL, ...CHAT, [name]: undefined };
      expect(() => loadChatConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow(name);
      try {
        loadChatConfig(env);
      } catch (e) {
        expect((e as Error).message).not.toContain("chat-secret-key");
        expect((e as Error).message).not.toContain("admin.internal");
      }
    });
  }

  test("rejects a non-http admin URL without echoing it", () => {
    for (const bad of ["not a url?k=hunter2", "ftp://hunter2.example"]) {
      try {
        loadChatConfig({ ...CHAT, SHIPWRIGHT_MCP_SERVER_ADMIN_URL: bad });
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).toContain(
          "SHIPWRIGHT_MCP_SERVER_ADMIN_URL",
        );
        expect((e as Error).message).not.toContain("hunter2");
      }
    }
  });
});
