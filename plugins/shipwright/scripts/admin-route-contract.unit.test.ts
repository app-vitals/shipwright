/**
 * Contract test: plugin skills, commands and scripts must not call task-store
 * routes that reject agent tokens (admin-only). Agents run with agent-scoped
 * tokens, so such a call is a guaranteed 403 at runtime.
 *
 * The admin-only route set is discovered from the live route definitions: the
 * real app is built, every registered route is probed with an agent token, and
 * a route is admin-only when it answers 403 with an "admin" message. No
 * hand-kept route list.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  assertAdminForbidden,
  type Principal,
} from "../../../task-store/src/access-policy.ts";
import { createTaskStoreApp } from "../../../task-store/src/app.ts";

const PLUGIN_DIR = join(import.meta.dir, "..");
const AGENT_TOKEN = "agent-token";

/** Documented human-only calls. Key: `${file-suffix} ${METHOD} ${route-prefix}`. */
export const ALLOWLIST: { file: string; route: string; reason: string }[] = [
  {
    file: "skills/task-store/SKILL.md",
    route: "/tokens",
    reason:
      "Human setup docs: an admin mints the agent token once; agents never call it.",
  },
];

export interface AdminRoute {
  method: string;
  /** Hono path pattern, e.g. /system-crons/:id/enable */
  path: string;
}

export async function discoverAdminRoutes(): Promise<AdminRoute[]> {
  const app = createTaskStoreApp({
    taskService: {} as never,
    tokenService: {
      async validate(raw: string) {
        return raw === AGENT_TOKEN
          ? { id: "tok-agent", agentId: "agent-1" }
          : null;
      },
      // Token management enforces admin in the service, so the double must too.
      async list(p: Principal) {
        assertAdminForbidden(p, "token management requires an admin token");
        return [];
      },
      async create(p: Principal) {
        assertAdminForbidden(p, "token management requires an admin token");
      },
      async update(p: Principal) {
        assertAdminForbidden(p, "token management requires an admin token");
      },
      async revoke(p: Principal) {
        assertAdminForbidden(p, "token management requires an admin token");
      },
    } as never,
    sessionService: {} as never,
  });
  const seen = new Set<string>();
  const admin: AdminRoute[] = [];
  for (const r of app.routes) {
    if (r.method === "ALL" || !r.path.startsWith("/")) continue;
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const url = `http://localhost${r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x")}`;
    const hasBody = r.method !== "GET" && r.method !== "DELETE";
    const res = await app.request(url, {
      method: r.method,
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      ...(hasBody ? { body: "{}" } : {}),
    });
    if (res.status !== 403) continue;
    if (/admin/i.test(await res.text()))
      admin.push({ method: r.method, path: r.path });
  }
  return admin;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "node_modules" || name === "coverage") continue;
      walk(p, out);
    } else if (
      /\.(md|ts|sh|json)$/.test(name) &&
      !/\.test\.[cm]?[jt]s$/.test(name)
    ) {
      out.push(p);
    }
  }
  return out;
}

const METHOD_RE =
  /(?:-X|--request)\s+["']?(GET|POST|PATCH|PUT|DELETE)\b|method:\s*["'](GET|POST|PATCH|PUT|DELETE)["']/i;
const CALL_RE = /TASK_STORE_URL\}?(\/[A-Za-z0-9_\-/{}$:.]*)/g;

function patternToRegex(path: string): RegExp {
  const src = path
    .split("/")
    .map((s) =>
      s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  return new RegExp(`^${src}/?$`);
}

export interface Violation {
  file: string;
  route: string;
  call: string;
}

export function findViolations(
  files: { file: string; text: string }[],
  admin: AdminRoute[],
  allowlist = ALLOWLIST,
): Violation[] {
  const out: Violation[] = [];
  const matchers = admin.map((a) => ({ ...a, re: patternToRegex(a.path) }));
  for (const { file, text } of files) {
    // Join backslash-continued lines so a multi-line `curl -X POST \` call is
    // scanned as one logical command (method and URL on different lines).
    for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
      for (const m of line.matchAll(CALL_RE)) {
        const called = m[1].replace(/\/+$/, "");
        // Method: look on the logical call line; absent → GET unless a body flag is present.
        const mm = METHOD_RE.exec(line);
        const method = (
          mm?.[1] ??
          mm?.[2] ??
          (/\s(-d|--data\S*)\s/.test(line) ? "POST" : "GET")
        ).toUpperCase();
        const concrete = called.replace(/\{[^}]*\}|\$\{?[A-Za-z_]+\}?/g, "x");
        for (const a of matchers) {
          if (a.method.toUpperCase() !== method) continue;
          if (!a.re.test(concrete)) continue;
          const allowed = allowlist.some(
            (w) => file.endsWith(w.file) && a.path.startsWith(w.route),
          );
          if (!allowed)
            out.push({ file, route: `${a.method} ${a.path}`, call: called });
        }
      }
    }
  }
  return out;
}

describe("admin-only task-store routes are not called by plugin skills/scripts", () => {
  it("discovers admin-only routes from the route definitions", async () => {
    const admin = await discoverAdminRoutes();
    const keys = admin.map((a) => `${a.method} ${a.path}`);
    expect(keys).toContain("POST /system-crons/:id/fire");
    expect(keys).toContain("POST /tokens");
  });

  it("no plugin file calls an admin-only route (outside the allowlist)", async () => {
    const admin = await discoverAdminRoutes();
    const files = walk(PLUGIN_DIR).map((f) => ({
      file: relative(PLUGIN_DIR, f),
      text: readFileSync(f, "utf8"),
    }));
    const violations = findViolations(files, admin);
    expect(
      violations.map((v) => `${v.file}: ${v.route} (called as ${v.call})`),
    ).toEqual([]);
  });

  it("fails naming file and route when a skill calls an admin-only route", () => {
    const admin = [{ method: "POST", path: "/system-crons/:id/fire" }];
    const v = findViolations(
      [
        {
          file: "skills/x/SKILL.md",
          text: 'curl -X POST "$SHIPWRIGHT_TASK_STORE_URL/system-crons/abc/fire"',
        },
      ],
      admin,
    );
    expect(v).toEqual([
      {
        file: "skills/x/SKILL.md",
        route: "POST /system-crons/:id/fire",
        call: "/system-crons/abc/fire",
      },
    ]);
  });

  it("detects the method across backslash-continued curl lines", () => {
    const admin = [{ method: "POST", path: "/system-crons/:id/fire" }];
    const v = findViolations(
      [
        {
          file: "commands/x.md",
          text: 'curl -sf -X POST \\\n  -H "Authorization: Bearer $T" \\\n  "$SHIPWRIGHT_TASK_STORE_URL/system-crons/abc/fire"',
        },
      ],
      admin,
    );
    expect(v).toEqual([
      {
        file: "commands/x.md",
        route: "POST /system-crons/:id/fire",
        call: "/system-crons/abc/fire",
      },
    ]);
  });

  it("does not flag agent-readable GETs on the same prefix", () => {
    const admin = [{ method: "POST", path: "/system-crons/:id/fire" }];
    const v = findViolations(
      [
        {
          file: "a.md",
          text: 'curl "$SHIPWRIGHT_TASK_STORE_URL/system-crons/abc/triggers"',
        },
      ],
      admin,
    );
    expect(v).toEqual([]);
  });

  it("allowlists documented human-only calls", () => {
    const admin = [{ method: "POST", path: "/tokens" }];
    const text = "curl -X POST $SHIPWRIGHT_TASK_STORE_URL/tokens";
    expect(
      findViolations([{ file: "skills/task-store/SKILL.md", text }], admin),
    ).toEqual([]);
    expect(
      findViolations([{ file: "skills/other/SKILL.md", text }], admin),
    ).toHaveLength(1);
  });
});
