/**
 * Extracts every task-store call the plugin makes and checks it against the
 * agent route policy (TASK_STORE_POLICY, exported by the agent package).
 * Used by route-policy-guard.unit.test.ts, which runs in CI.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ruleMatches } from "@app-vitals/agent-lib/route-policy";

export interface PolicyShape {
  methods: readonly string[];
  paths: readonly string[];
  rules?: readonly { method: string; path: string }[];
}

export interface Call {
  file: string;
  method: string;
  path: string;
}

/** Calls left out on purpose. `file` is a path suffix ("" matches any file). */
export const EXCLUDED: {
  file: string;
  method: string;
  path: string;
  reason: string;
}[] = [
  {
    file: "skills/task-store/SKILL.md",
    method: "POST",
    path: "/tokens",
    reason: "Token minting: a human admin does it once; agents never call it.",
  },
  {
    file: "",
    method: "POST",
    path: "/system-crons/{}/fire",
    reason: "System-cron fire is scheduler-only; agents never call it.",
  },
];

/** Where the policy lives, named in every failure message. */
export const POLICY_FILE =
  "app-vitals/agent: admin/src/default-credential-routes.ts (TASK_STORE_POLICY)";

const METHOD_RE =
  /(?:-X|--request)\s+["']?(GET|POST|PATCH|PUT|DELETE)\b|method:\s*["'](GET|POST|PATCH|PUT|DELETE)["']|\b(GET|POST|PATCH|PUT|DELETE)\s+["']?\$\{?SHIPWRIGHT_TASK_STORE_URL/;
const CALL_RE = /TASK_STORE_URL\}?(\/[A-Za-z0-9_\-/{}$:.%]*)/g;

/** Every task-store call in `text`; backslash-continued lines count as one command. */
export function extractCalls(file: string, text: string): Call[] {
  const calls: Call[] = [];
  for (const line of text.replace(/\\\r?\n/g, " ").split("\n")) {
    for (const m of line.matchAll(CALL_RE)) {
      const mm = METHOD_RE.exec(line);
      const method = (
        mm?.[1] ??
        mm?.[2] ??
        mm?.[3] ??
        (/\s(-d|--data\S*)\s/.test(line) ? "POST" : "GET")
      ).toUpperCase();
      // Placeholders ({id}, $VAR, ${VAR}) become one `{}` segment.
      const path = m[1]
        .replace(/\/+$/, "")
        .replace(/(?<=[A-Za-z0-9_-])(?:\{[^}]*\}|\$\{?[A-Za-z_]+\}?)/g, "") // glued suffix like {account-query}
        .replace(/\{[^}]*\}|\$\{?[A-Za-z_]+\}?/g, "{}");
      // "SHIPWRIGHT_TASK_STORE_URL/TOKEN" in prose names two env vars, not a route.
      if (path === "/TOKEN") continue;
      calls.push({ file, method, path: path || "/" });
    }
  }
  return calls;
}

function toRule(method: string, pattern: string) {
  const subpaths = pattern.endsWith("/**");
  const base = subpaths ? pattern.slice(0, -3) : pattern;
  const path = base
    .split("/")
    .map((s) => (s === "*" ? "{x}" : s))
    .join("/");
  return { method: method.toUpperCase(), path, subpaths };
}

export function policyAllows(
  policy: PolicyShape,
  method: string,
  path: string,
): boolean {
  const upper = method.toUpperCase();
  const concrete = path.replace(/\{\}/g, "x");
  const rules = [
    ...policy.methods.flatMap((m) => policy.paths.map((p) => toRule(m, p))),
    ...(policy.rules ?? []).map((r) => toRule(r.method, r.path)),
  ];
  return rules.some((r) =>
    ruleMatches(
      r.method === "*" ? { ...r, method: upper } : r,
      upper,
      concrete,
    ),
  );
}

function isExcluded(c: Call, excluded: typeof EXCLUDED): boolean {
  return excluded.some((e) => {
    const re = new RegExp(
      `^${e.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{\}/g, "[^/]+")}$`,
    );
    return (
      c.file.endsWith(e.file) &&
      e.method === c.method &&
      re.test(c.path.replace(/\{\}/g, "x"))
    );
  });
}

/** Calls the policy does not allow and the exclusion list does not cover. */
export function findDenied(
  calls: Call[],
  policy: PolicyShape,
  excluded = EXCLUDED,
): Call[] {
  return calls.filter(
    (c) => !policyAllows(policy, c.method, c.path) && !isExcluded(c, excluded),
  );
}

export function describeDenied(c: Call): string {
  return `${c.file}: ${c.method} ${c.path} is not allowed by the agent route policy; allow it in ${POLICY_FILE} or exclude it in EXCLUDED`;
}

export function collectCalls(pluginDir: string): Call[] {
  const out: Call[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== "node_modules" && name !== "coverage") walk(p);
      } else if (
        /\.(md|ts|sh|json)$/.test(name) &&
        !/\.test\.[cm]?[jt]s$/.test(name) &&
        name !== "route-policy-guard.ts"
      ) {
        out.push(
          ...extractCalls(relative(pluginDir, p), readFileSync(p, "utf8")),
        );
      }
    }
  };
  walk(pluginDir);
  return out;
}
