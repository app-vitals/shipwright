/**
 * plugins/shipwright/scripts/pattern-security-detectors.unit.test.ts
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runPattern } from "./pattern-detectors.ts";
import {
  detectRouteAuth,
  detectSecretComparison,
  detectSecretLogging,
  runSecurityDetector,
} from "./pattern-security-detectors.ts";

const pat = (type: string, detector: Record<string, unknown> = {}) =>
  ({ id: "p", detector: { type, ...detector }, paths: ["**/*.ts"] }) as never;

const file = (content: string, path = "src/routes/a.ts") => [{ path, content }];

describe("route-auth", () => {
  const run = (
    content: string,
    opts: Record<string, unknown> = {},
    path?: string,
  ) =>
    detectRouteAuth(pat("route-auth", opts), file(content, path)).map(
      (v) => v.snippet,
    );

  test("flags an unguarded route with file, line, snippet and id", () => {
    expect(
      detectRouteAuth(
        pat("route-auth"),
        file('const x = 1;\napp.get("/users", (c) => c.json([]));\n'),
      ),
    ).toEqual([
      {
        patternId: "p",
        file: "src/routes/a.ts",
        line: 2,
        snippet: 'app.get("/users", (c) => c.json([]));',
      },
    ]);
  });

  test("covers every method and receiver shape", () => {
    const src = [
      'app.post("/a", h);',
      'router.put("/b", h);',
      'server.patch("/c", h);',
      'metricsApp.delete("/d", h);',
      'userRouter.all("/e", h);',
      'apiRoutes.get("/f", h);',
      'this.app.get("/g", h);',
      'const api = new Hono();\napi.get("/h", h);',
    ].join("\n");
    expect(run(src)).toHaveLength(8);
  });

  test("ignores HTTP clients, maps, getters and schema openapi calls", () => {
    const src = [
      'client.get("/x", { params });',
      'await apiClient.post("/x", body);',
      'map.get("/x");',
      'headers.get("authorization");',
      'app.get("env");',
      'z.string().openapi({ example: "/x" });',
      'request(app).get("/health").expect(200);',
      'makeClient().get("/x", { headers });',
    ].join("\n");
    expect(run(src)).toEqual([]);
  });

  test("ignores registrations in comments and strings", () => {
    expect(
      run('// app.get("/x", h)\nconst s = \'app.get("/y", h)\';\n'),
    ).toEqual([]);
  });

  test("a guard argument allows the route", () => {
    const src = [
      'app.get("/a", requireAuth, (c) => c.json({}));',
      'app.get("/b", deps.requireAuth, h);',
      'app.get("/c", createBearerAuthMiddleware({ tokenService }), h);',
      'app.get("/d", sessionMiddleware, h);',
      'app.get("/e", apiKeyGuard, h);',
      'app.get("/f", authMiddleware, h);',
      'app.get("/g", dev ? createMiddleware(async (c, next) => next()) : createCombinedAuthMiddleware(k), h);',
    ].join("\n");
    expect(run(src)).toEqual([]);
  });

  test("words like author and explicit no-auth names are not guards", () => {
    const src = [
      'app.get("/a", authorMiddleware, h);',
      'app.get("/b", publicNoAuthMiddleware, h);',
      'app.get("/c", optionalAuth, h);',
      'app.get("/d", h.authorize);',
    ].join("\n");
    expect(run(src)).toHaveLength(4);
  });

  test("a guard inside the handler body or in the path does not count", () => {
    const src = [
      'app.get("/a", (c) => { requireAuth(c); return c.json({}); });',
      'app.get("/b", async function (c) { await authMiddleware(c); });',
      'app.get("/c", wrap(async (c) => requireAuth(c)));',
      'app.get("/auth/login", h);',
    ].join("\n");
    expect(run(src)).toHaveLength(4);
  });

  test("the guard option replaces the default", () => {
    const src = 'app.get("/a", gatekeeper, h);\napp.get("/b", requireAuth, h);';
    expect(run(src, { guard: "\\bgatekeeper\\b" })).toEqual([
      'app.get("/b", requireAuth, h);',
    ]);
  });

  test("an earlier use() with a guard covers what follows, not what precedes", () => {
    const src = [
      'app.get("/before", h);',
      'app.use("*", requireAuth);',
      'app.get("/after", h);',
      'other.get("/x", h);',
    ].join("\n");
    expect(run(src, {})).toEqual(['app.get("/before", h);']);
    expect(
      run(src.replace('other.get("/x", h);', 'router.get("/x", h);')),
    ).toEqual(['app.get("/before", h);', 'router.get("/x", h);']);
  });

  test("use() with no path covers everything on the receiver", () => {
    expect(run('app.use(authMiddleware);\napp.get("/a", h);')).toEqual([]);
  });

  test("use() path forms: prefix, exact and parameter equivalence", () => {
    const src = [
      'app.use("/admin/*", requireAuth);',
      'app.use("/agents/:id/adherence", auth);',
      'app.get("/admin", h);',
      'app.get("/admin/a/b", h);',
      'app.get("/agents/{id}/adherence", h);',
      'app.get("/administrator", h);',
      'app.get("/agents/:id/adherence/more", h);',
      'app.get("/agents/:id", h);',
    ].join("\n");
    expect(run(src)).toEqual([
      'app.get("/administrator", h);',
      'app.get("/agents/:id/adherence/more", h);',
      'app.get("/agents/:id", h);',
    ]);
  });

  test("a literal use() segment does not cover a parameter route", () => {
    expect(
      run('app.use("/agents/all/x", auth);\napp.get("/agents/:id/x", h);'),
    ).toHaveLength(1);
  });

  test("a non-guard use() does not cover", () => {
    expect(run('app.use("*", logger());\napp.get("/a", h);')).toHaveLength(1);
  });

  test("use() does not leak to another app with the same name", () => {
    const src = [
      "function a() {",
      "  const app = new Hono();",
      '  app.use("*", requireAuth);',
      '  app.get("/a", h);',
      "}",
      "function b() {",
      "  const app = new Hono();",
      '  app.get("/b", h);',
      "}",
    ].join("\n");
    expect(run(src)).toEqual(['app.get("/b", h);']);
  });

  describe("router name scoping", () => {
    const guarded = (...rest: string[]) =>
      run(
        ["const app = new Hono();", 'app.use("*", requireAuth);', ...rest].join(
          "\n",
        ),
      );

    test.each([
      [
        "a property in a response object",
        'app.get("/s", (c) => c.json({ ok: true, app: "x" }));',
      ],
      ["a property in a call argument", "register(1, { id, app: name });"],
      ["a variable in a handler", 'app.get("/s", (c) => { const app = 1; });'],
      ["a variable in a sibling block", "if (x) {\n  let app = other();\n}"],
      ["a destructured variable", "function f() { const { app } = deps(); }"],
      ["a loop variable", "for (const app of list) {\n  app.start();\n}"],
      ["a block arrow parameter", "const f = (app: string) => { log(app); };"],
      ["an expression arrow parameter", "list.map((app: App) => app.name);"],
      ["an expression arrow, no semi", "const f = (app: A) => app.name"],
      ["a function parameter", "function f(x: string, app: Hono) {}"],
      ["an object return type", "function f(app: A): { ok: boolean } {}"],
      ["a generic return type", "function f(app: A): Map<string, B> {}"],
      ["a method parameter", "class A {\n  run(app?: Hono): void {}\n}"],
      ["an interface signature", "interface A {\n  run(app: Hono): void;\n}"],
      ["a ternary branch", "log(x ? app : y);"],
    ])("%s does not hide the guard", (_, between) => {
      expect(guarded(between, 'app.get("/a", h);')).toEqual([]);
    });

    test("an unguarded router in the same file is still reported", () => {
      expect(
        guarded(
          'app.get("/s", (c) => c.json({ ok: true, app: "x" }));',
          'app.get("/a", h);',
          'router.get("/open", h);',
        ),
      ).toEqual(['router.get("/open", h);']);
    });

    test.each([
      ["a block", '{\n  const app = new Hono();\n  app.get("/in", h);\n}'],
      [
        "a handler",
        'run(() => {\n  const app = new Hono();\n  app.get("/in", h);\n});',
      ],
      ["a typed parameter", 'function f(app: Hono) {\n  app.get("/in", h);\n}'],
      [
        "an untyped parameter after a sibling variable",
        'function g() { const app = 1; }\nfunction f(app) {\n  app.get("/in", h);\n}',
      ],
      [
        "a destructured parameter after a property",
        'x({ a, app: 1 });\nfunction f({ app }: Deps) {\n  app.get("/in", h);\n}',
      ],
      [
        "a destructured variable",
        'function f() {\n  const { app } = deps();\n  app.get("/in", h);\n}',
      ],
      ["a bare arrow parameter", 'list.map(app => app\n  .get("/in", h));'],
      [
        "an expression arrow parameter",
        'const f = (app: Hono) =>\n  app.get("/in", h);',
      ],
      [
        "an arrow with a return type",
        'const f = (app: Hono): Hono<{ a: B }, C> => {\n  return app.get("/in", h);\n};',
      ],
      [
        "a method returning a function type",
        'class A {\n  run(app: Hono): () => void {\n    app.get("/in", h);\n  }\n}',
      ],
      [
        "a type argument list in an arrow body",
        'const f = (app: Hono) => make<A, B>(app.get("/in", h));',
      ],
      [
        "a hoisted var",
        'function f() {\n  if (x) { var app = new Hono(); }\n  app.get("/in", h);\n}',
      ],
      [
        "a method returning a function that returns an object type",
        'class A {\n  run(app: Hono): () => { a: B } {\n    app.get("/in", h);\n  }\n}',
      ],
      [
        "a constructor property parameter",
        'class A {\n  constructor(private app: Hono) {\n    app.get("/in", h);\n  }\n}',
      ],
      [
        "a later declarator, after a property",
        'x({ a, app: 1 });\nfunction f() {\n  const n = [1, 2], app = new Hono();\n  app.get("/in", h);\n}',
      ],
    ])("a router shadowed by %s is reported", (_, inner) => {
      expect(guarded(inner).join()).toContain('.get("/in", h)');
    });

    test.each([
      [
        "a parameter",
        'function f(app: Hono) {\n  app.use("*", requireAuth);\n}',
      ],
      [
        "an expression arrow parameter",
        'const f = (app: Hono) => app.use("*", requireAuth);',
      ],
      [
        "an inner variable",
        'function f() {\n  const app = new Hono();\n  app.use("*", requireAuth);\n}',
      ],
    ])("a use() on %s does not cover the outer router", (_, inner) => {
      const src = `const app = new Hono();\n${inner}\napp.get("/out", h);`;
      expect(run(src)).toEqual(['app.get("/out", h);']);
    });

    test("parameters of two functions do not share a use()", () => {
      const src = [
        "function a(app: Hono) {",
        '  app.use("*", requireAuth);',
        "}",
        "const b = (x: string, app: Hono) => {",
        '  app.get("/b", h);',
        "};",
      ].join("\n");
      expect(run(src)).toEqual(['app.get("/b", h);']);
    });
  });

  test("chained registrations share the chain's use()", () => {
    const guarded =
      'export const r = new Hono()\n  .use("*", requireAuth)\n  .get("/a", (c) => c.json({}));\nr.get("/b", h);';
    expect(run(guarded)).toEqual([]);
    const open =
      'export const r = new Hono()\n  .get("/a", (c) => c.json({}))\n  .post("/b", h);';
    expect(run(open)).toEqual([
      '.get("/a", (c) => c.json({}))',
      '.post("/b", h);',
    ]);
  });

  test("openapi(): resolves createRoute method, path and middleware", () => {
    const src = [
      "const a = createRoute({",
      '  method: "get",',
      '  path: "/a/{id}",',
      "  middleware: [requireAuth] as const,",
      "  responses: {},",
      "});",
      "const b = createRoute({",
      '  method: "post",',
      '  path: "/b",',
      "  security: [{ bearerAuth: [] }],",
      "  responses: {},",
      "});",
      "app.openapi(a, h);",
      "app.openapi(b, h);",
    ].join("\n");
    expect(run(src)).toEqual(["app.openapi(b, h);"]);
    expect(run(src, { public: ["POST /b"] })).toEqual([]);
  });

  test("openapi(): unresolved route is named by its identifier", () => {
    const src = "app.openapi(listRoute, async (c) => c.json([]));";
    expect(run(src)).toEqual([src]);
  });

  test("openapi(): covered by a use() matching the resolved path", () => {
    const src = [
      'const a = createRoute({ method: "get", path: "/a/{id}" });',
      'app.use("/a/:id", auth);',
      "app.openapi(a, h);",
    ].join("\n");
    expect(run(src)).toEqual([]);
  });

  test("a bare first line becomes a 'METHOD /path' snippet", () => {
    const src = [
      'const r = createRoute({ method: "get", path: "/r" });',
      "app.openapi(",
      "  r,",
      "  h,",
      ");",
      "app.post(",
      '  "/p",',
      "  h,",
      ");",
    ].join("\n");
    expect(run(src)).toEqual(["GET /r", "POST /p"]);
  });

  test("constant and template paths are still routes", () => {
    const src = [
      'const P = "/p";',
      "app.get(P, h);",
      "app.get(OTHER_PATH, h);",
      "app.get(`/x/${group}`, h);",
    ].join("\n");
    expect(run(src)).toHaveLength(3);
    expect(run(src, { public: ["GET /p", "/x/:group"] })).toEqual([
      "app.get(OTHER_PATH, h);",
    ]);
  });

  test("an entry for an unreadable path matches that expression only", () => {
    const src = [
      "app.get(`${A}${B}`, h);",
      "app.get(`${ADMIN}`, h);",
      "app.get(PRM_PATH, h);",
      "app.get(ADMIN_PATH, h);",
    ].join("\n");
    expect(run(src, { public: ["GET ${A}${B}", "GET PRM_PATH"] })).toEqual([
      "app.get(`${ADMIN}`, h);",
      "app.get(ADMIN_PATH, h);",
    ]);
  });

  test("public entries: method, bare path, wildcard, exactness", () => {
    const src = [
      'app.get("/health", h);',
      'app.get("/health/ready", h);',
      'app.post("/health", h);',
      'app.get("/public/a/b", h);',
    ].join("\n");
    expect(run(src, { public: ["GET /health", "/public/*"] })).toEqual([
      'app.get("/health/ready", h);',
      'app.post("/health", h);',
    ]);
    expect(run(src, { public: ["/health", "/health/*", "/public/*"] })).toEqual(
      [],
    );
  });

  test("mounted_behind_auth globs allow a whole file", () => {
    const src = 'app.get("/a", h);';
    expect(run(src, { mounted_behind_auth: ["src/routes/*.ts"] })).toEqual([]);
    expect(run(src, { mounted_behind_auth: ["other/**"] })).toHaveLength(1);
  });

  test("guard_names match whole names, beside the guard regex", () => {
    const src = [
      'app.get("/a", gate, h);',
      'app.get("/b", gate(), h);',
      'app.get("/c", policy.required, h);',
      'app.get("/d", policy?.required, h);',
      'app.get("/e", requireAuth, h);',
      'app.get("/f", gateway, h);',
      'app.get("/g", Gate, h);',
      'app.get("/h", policy.optional, h);',
      'app.get("/i", (c) => gate(c));',
      'app.get("/gate", h);',
    ].join("\n");
    expect(run(src, { guard_names: ["gate", "policy.required"] })).toEqual([
      'app.get("/f", gateway, h);',
      'app.get("/g", Gate, h);',
      'app.get("/h", policy.optional, h);',
      'app.get("/i", (c) => gate(c));',
      'app.get("/gate", h);',
    ]);
  });

  test("guard_names count in use() and createRoute middleware", () => {
    const src = [
      'app.use("*", gate);',
      'app.get("/a", h);',
      'const r = createRoute({ method: "get", path: "/b", middleware: [gate] });',
      "other.openapi(r, h);",
      "const otherApp = new Hono();",
    ].join("\n");
    expect(run(src, { guard_names: ["gate"] })).toEqual([]);
  });

  test("rejects malformed options", () => {
    expect(() =>
      detectRouteAuth(pat("route-auth", { guard_names: "gate" }), []),
    ).toThrow("detector.guard_names");
    expect(() => detectRouteAuth(pat("route-auth", { public: 3 }), [])).toThrow(
      "detector.public",
    );
    expect(() =>
      detectRouteAuth(pat("route-auth", { mounted_behind_auth: [""] }), []),
    ).toThrow("detector.mounted_behind_auth");
    expect(() =>
      detectRouteAuth(pat("route-auth", { guard: "(" }), []),
    ).toThrow("detector.guard");
  });
});

describe("secret-comparison", () => {
  const run = (content: string, opts: Record<string, unknown> = {}) =>
    detectSecretComparison(
      pat("secret-comparison", opts),
      file(content, "src/middleware/a.ts"),
    ).map((v) => v.snippet);

  test.each([
    "if (token === expected) {}",
    "if (expected !== apiKey) {}",
    "if (req.body.password == stored) {}",
    "if (a?.clientSecret != b) {}",
    'if (req.headers["x-api-key"] !== key) {}',
    'if (c.req.header("x-api-key") !== key) {}',
    'if (request.headers.get("authorization") !== expected) {}',
    'if (hmac.update(body).digest("hex") === provided) {}',
    "if (signature.toString('hex') !== other) {}",
    "if (auth !== `Bearer ${token}`) {}",
    'if (header === "Bearer " + token) {}',
    "if (user.passwordHash === x || sig === expectedSignature) {}",
    "const ok = provided === (deps.internalToken ?? fallback);",
    "const ok = SESSION_SECRET === value;",
    "const ok = privateKey! === value;",
  ])("flags %s", (src) => {
    expect(run(src)).toEqual([src]);
  });

  test.each([
    'if (token === "") {}',
    "if (token !== undefined) {}",
    "if (null === secret) {}",
    "if (password != null) {}",
    "if (apiKey === false) {}",
    "if (signature === `v1`) {}",
    'if (typeof token === "string") {}',
    "if (typeof token !== typeof other) {}",
    "if (token.length !== expected.length) {}",
    "if (tokenCount === limit) {}",
    "if (tokenType === kind) {}",
    "if (timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {}",
    "// token === expected",
    'const s = "token === expected";',
    "const f = (token) => token;",
    "if (pageToken !== nextPageToken) {}",
  ])("spares %s", (src) => {
    expect(run(src, { allow: ["pageToken", "nextPageToken"] })).toEqual([]);
  });

  test("allow ignores names regardless of separators and case", () => {
    expect(run("if (a.next_page_token !== b) {}", {})).toHaveLength(1);
    expect(
      run("if (a.next_page_token !== b) {}", { allow: ["nextPageToken"] }),
    ).toEqual([]);
  });

  test("names option replaces the default name rule", () => {
    const src = "a(pin === x);\nb(token === y);";
    expect(run(src, { names: "pin$" })).toEqual(["a(pin === x);"]);
  });

  test("secret_names add exact names, normalized like the names regex", () => {
    const src = "a(userPin === x);\nb(pin_count === y);\nc(token === z);";
    expect(run(src, { secret_names: ["user_pin"] })).toEqual([
      "a(userPin === x);",
      "c(token === z);",
    ]);
    expect(
      run(src, { secret_names: ["user-pin"], allow: ["userPin"] }),
    ).toEqual(["c(token === z);"]);
    expect(() => run(src, { secret_names: [""] })).toThrow(
      "detector.secret_names",
    );
  });

  test("flags a comparison inside a template interpolation", () => {
    expect(run("const s = `${token === other}`;")).toHaveLength(1);
  });

  test("a multi-line comparison reports the operator line once", () => {
    expect(run("const ok =\n  token ===\n  expected;")).toEqual(["token ==="]);
  });
});

describe("secret-logging", () => {
  const run = (content: string, opts: Record<string, unknown> = {}) =>
    detectSecretLogging(
      pat("secret-logging", opts),
      file(content, "src/services/a.ts"),
    ).map((v) => v.snippet);

  test.each([
    "console.log(token);",
    "console.error('failed', apiKey);",
    "logger.info({ token });",
    "log.debug({ auth: config.clientSecret });",
    "this.auditLogger.warn(`using ${password}`);",
    "console.log('h', req.headers);",
    'console.log(req.headers["authorization"]);',
    'console.log(c.req.header("cookie"));',
    "console.log(JSON.stringify(headers));",
    "console.log({ ...headers });",
    "console.log(token.slice(0, 8));",
    "console.log(ok ? token : null);",
    "console.log(token ?? 'none');",
    "logger.info({\n  user,\n  refreshToken,\n});",
  ])("flags %s", (src) => {
    expect(run(src)).toHaveLength(1);
  });

  test.each([
    "console.log('token expired');",
    "console.log(`no password set`);",
    "console.log({ token: 'redacted' });",
    "console.log({ password: false, id });",
    "console.log(token.length);",
    "console.log(token.id);",
    "console.log(!token, !!secret);",
    "console.log(typeof apiKey);",
    "console.log(Boolean(password));",
    "console.log(token ? 'set' : 'unset');",
    "console.log(x.ok && cfg.secret ? 1 : 2);",
    "console.log(token === undefined);",
    "console.log(redact(token));",
    "console.log(maskSecret(apiKey), hashToken(token));",
    "console.log(createHash('sha256').update(token).digest('hex'));",
    "console.log(fingerprint(req.headers));",
    "console.log(tokenCount, inputTokens);",
    "Math.log(token);",
    "sendToken(token);",
    "// console.log(token)",
  ])("spares %s", (src) => {
    expect(run(src)).toEqual([]);
  });

  test("allow, names, loggers and safe are configurable", () => {
    expect(run("console.log(image.digest);", { allow: ["digest"] })).toEqual(
      [],
    );
    expect(run("console.log(pin);", { names: "pin$" })).toHaveLength(1);
    expect(run("audit.write(token);")).toEqual([]);
    expect(run("audit.write(token);", { loggers: "^audit$" })).toHaveLength(1);
    expect(run("console.log(scrub(token));")).toHaveLength(1);
    expect(run("console.log(scrub(token));", { safe: "scrub" })).toEqual([]);
  });

  test("logger_names add exact receivers beside the loggers regex", () => {
    const opts = { logger_names: ["audit"] };
    expect(run("audit.write(token);", opts)).toHaveLength(1);
    expect(run("this.audit.write(token);", opts)).toHaveLength(1);
    expect(run("console.log(token);", opts)).toHaveLength(1);
    expect(run("Audit.write(token);", opts)).toEqual([]);
    expect(run("auditTrail.write(token);", opts)).toEqual([]);
  });

  test("safe_callees add exact names, ignoring case like the safe regex", () => {
    const opts = { safe_callees: ["Scrub"] };
    expect(run("console.log(scrub(token));", opts)).toEqual([]);
    expect(run("console.log(util.SCRUB(token));", opts)).toEqual([]);
    expect(run("console.log(redact(token));", opts)).toEqual([]);
    expect(run("console.log(scrubNot(token));", opts)).toHaveLength(1);
  });

  test("secret_names add to what is flagged", () => {
    expect(run("console.log(pin);")).toEqual([]);
    expect(run("console.log(pin);", { secret_names: ["PIN"] })).toHaveLength(1);
  });

  test.each(["logger_names", "safe_callees"])(
    "a %s entry that is not one identifier is rejected",
    (key) => {
      expect(() => run("", { [key]: ["app.audit"] })).toThrow(
        `detector.${key}: "app.audit" must be a single identifier`,
      );
    },
  );

  test.each(["secret_names", "logger_names", "safe_callees"])(
    "a malformed %s is rejected",
    (key) => {
      expect(() => run("", { [key]: 3 })).toThrow(`detector.${key}`);
    },
  );
});

describe("runSecurityDetector and exclude", () => {
  test("rejects an unknown type", () => {
    expect(() => runSecurityDetector(pat("nope"), [])).toThrow(
      "unknown detector type",
    );
  });

  test("exclude drops files before any detector runs", () => {
    const root = mkdtempSync(join(tmpdir(), "exclude-"));
    for (const rel of ["src/a.ts", "src/a.test.ts", "test/b.ts"]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), "eval(1);\n");
    }
    const exclude = ["**/*.test.ts", "**/test/**"];
    for (const detector of [
      { type: "forbidden-pattern", pattern: "eval", exclude },
      { type: "forbidden-path", exclude },
    ]) {
      expect(
        runPattern(root, {
          id: "x",
          detector,
          paths: ["**/*.ts"],
        }).map((v) => v.file),
      ).toEqual(["src/a.ts"]);
    }
    expect(() =>
      runPattern(root, {
        id: "x",
        detector: { type: "forbidden-path", exclude: 4 },
        paths: ["**/*.ts"],
      }),
    ).toThrow("detector.exclude");
    rmSync(root, { recursive: true, force: true });
  });
});
