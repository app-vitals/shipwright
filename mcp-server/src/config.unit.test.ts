import { describe, expect, test } from "bun:test";
import {
  CHAT_MAX_FILE_VAR,
  CHAT_MAX_WAIT_VAR,
  CHAT_UPSTREAM_VARS,
  ConfigError,
  DEFAULT_CHAT_MAX_FILE_BYTES,
  DEFAULT_CHAT_MAX_WAIT_SECONDS,
  idleTimeoutSeconds,
  loadAdminAllowedEmails,
  loadChatConfig,
  loadChatMaxFileBytes,
  loadChatMaxWaitSeconds,
  loadChatRedirectUris,
  loadConfig,
  loadExtraRedirectUris,
  loadMemberSignIn,
  MEMBER_SIGN_IN_VAR,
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

describe("loadChatRedirectUris", () => {
  const V = "SHIPWRIGHT_MCP_SERVER_CHAT_REDIRECT_URIS";
  test("unset or blank is empty; list is split and trimmed", () => {
    expect(loadChatRedirectUris({})).toEqual([]);
    expect(loadChatRedirectUris({ [V]: " " })).toEqual([]);
    expect(
      loadChatRedirectUris({
        [V]: "https://a.example/cb ,https://b.example/cb",
      }),
    ).toEqual(["https://a.example/cb", "https://b.example/cb"]);
  });
  test("is independent of the extra-redirect setting", () => {
    expect(
      loadChatRedirectUris({
        SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS: "https://a.example/cb",
      }),
    ).toEqual([]);
  });
  test("rejects invalid entries naming only the variable", () => {
    for (const bad of [
      "http://a.example/cb",
      "https://u:p@a.example/cb",
      "x",
    ]) {
      try {
        loadChatRedirectUris({ [V]: bad });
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

describe("loadChatMaxWaitSeconds", () => {
  test("defaults to 45 seconds when unset or blank", () => {
    expect(DEFAULT_CHAT_MAX_WAIT_SECONDS).toBe(45);
    expect(loadChatMaxWaitSeconds({})).toBe(45);
    expect(loadChatMaxWaitSeconds({ [CHAT_MAX_WAIT_VAR]: " " })).toBe(45);
  });

  test("reads a whole number of seconds from 1 to 180", () => {
    expect(loadChatMaxWaitSeconds({ [CHAT_MAX_WAIT_VAR]: "1" })).toBe(1);
    expect(loadChatMaxWaitSeconds({ [CHAT_MAX_WAIT_VAR]: "30" })).toBe(30);
    expect(loadChatMaxWaitSeconds({ [CHAT_MAX_WAIT_VAR]: "180" })).toBe(180);
  });

  test("anything else is a ConfigError naming the variable only", () => {
    for (const bad of ["0", "-5", "181", "1.5", "abc"]) {
      try {
        loadChatMaxWaitSeconds({ [CHAT_MAX_WAIT_VAR]: bad });
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).toContain(CHAT_MAX_WAIT_VAR);
      }
    }
  });
});

describe("loadChatMaxFileBytes", () => {
  test("defaults to 1 MB when unset or blank", () => {
    expect(CHAT_MAX_FILE_VAR).toBe("SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES");
    expect(DEFAULT_CHAT_MAX_FILE_BYTES).toBe(1_048_576);
    expect(loadChatMaxFileBytes({})).toBe(1_048_576);
    expect(loadChatMaxFileBytes({ [CHAT_MAX_FILE_VAR]: " " })).toBe(1_048_576);
  });

  test("reads a whole number of bytes from 1 to the platform's 10 MB", () => {
    for (const n of [1, 2048, 10_485_760]) {
      expect(loadChatMaxFileBytes({ [CHAT_MAX_FILE_VAR]: String(n) })).toBe(n);
    }
  });

  test("anything else is a ConfigError naming the variable only", () => {
    for (const bad of ["0", "-5", "10485761", "1.5", "1e6", "1MB"]) {
      expect(() => loadChatMaxFileBytes({ [CHAT_MAX_FILE_VAR]: bad })).toThrow(
        ConfigError,
      );
      expect(() => loadChatMaxFileBytes({ [CHAT_MAX_FILE_VAR]: bad })).toThrow(
        CHAT_MAX_FILE_VAR,
      );
    }
  });
});

describe("idleTimeoutSeconds", () => {
  test("sits above the maximum wait and within Bun's 255 s cap", () => {
    expect(idleTimeoutSeconds(45)).toBeGreaterThan(45);
    expect(idleTimeoutSeconds(40)).toBeGreaterThan(40);
    expect(idleTimeoutSeconds(180)).toBeGreaterThan(180);
    expect(idleTimeoutSeconds(180)).toBeLessThanOrEqual(255);
    expect(idleTimeoutSeconds(1000)).toBe(255);
  });
});

describe("loadMemberSignIn", () => {
  test('is off when unset, blank or "false"', () => {
    expect(MEMBER_SIGN_IN_VAR).toBe("SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN");
    expect(loadMemberSignIn({})).toBe(false);
    for (const off of ["", "  ", "false", " false "]) {
      expect(loadMemberSignIn({ [MEMBER_SIGN_IN_VAR]: off })).toBe(false);
    }
  });

  test('is on only for "true"', () => {
    expect(loadMemberSignIn({ [MEMBER_SIGN_IN_VAR]: "true" })).toBe(true);
    expect(loadMemberSignIn({ [MEMBER_SIGN_IN_VAR]: " true " })).toBe(true);
  });

  test("anything else is a ConfigError naming the variable, never the value", () => {
    for (const bad of ["1", "yes", "on", "TRUE", "False", "maybe-later"]) {
      const run = () => loadMemberSignIn({ [MEMBER_SIGN_IN_VAR]: bad });
      expect(run).toThrow(ConfigError);
      expect(run).toThrow(MEMBER_SIGN_IN_VAR);
    }
    let message = "";
    try {
      loadMemberSignIn({ [MEMBER_SIGN_IN_VAR]: "maybe-later" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("maybe-later");
  });
});
