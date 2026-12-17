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
  {
    file: "references/review/private-detail-check.md",
    method: "GET",
    path: "/prs/{}/review-passes",
    reason:
      "Step 5 reads the original of a privacy-rewritten finding. Until app-vitals/agent allows this GET for the review agent, the call is refused and the review continues with the posted text (never fatal).",
  },
  {
    file: "commands/unblock.md",
    method: "GET",
    path: "/prs/{}/review-passes",
    reason:
      "Withheld-finding originals are for a person only: unblock reads them only in a person's own interactive session and skips the read in an agent run, so agents never need it in the policy.",
  },
  // Known gaps: script calls the policy does not allow yet. Each should be
  // added to TASK_STORE_POLICY (then removed here) or the script changed.
  ...[
    ["scripts/check-site-docs-freshness.ts", "GET", "/cron-runs/latest"],
    ["scripts/coverage-summary.ts", "GET", "/coverage-snapshots"],
    ["scripts/coverage-summary.ts", "POST", "/coverage-snapshots"],
    ["scripts/agent-readiness-scorer.ts", "GET", "/readiness-snapshots/latest"],
    ["scripts/agent-readiness-scorer.ts", "POST", "/readiness-snapshots"],
  ].map(([file, method, path]) => ({
    file,
    method,
    path,
    reason: "Known gap: not in TASK_STORE_POLICY yet; agent tokens get 403.",
  })),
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
  if (file.endsWith(".ts")) calls.push(...extractScriptCalls(file, text));
  return calls;
}

/**
 * Names that hold the task-store base URL when they reach a script by
 * parameter or property (`deps.baseUrl`, `cfg.url`), where no local
 * declaration says where the value came from.
 */
export const STORE_URL_NAMES = ["baseUrl", "storeUrl", "taskStoreUrl"];

/**
 * Scripts that read the task-store URL but build every request through a
 * helper taking the path as an argument (`${base}${path}`), so no call can be
 * extracted. Their paths are not checked by this guard.
 */
export const HELPER_ROUTED: { file: string; reason: string }[] = [
  {
    file: "scripts/learn-dream-tasks.ts",
    reason: "getJson(path) appends the path to o.baseUrl.",
  },
  {
    file: "scripts/cron-run-recorder.ts",
    reason: "call(deps, method, path) appends the path to deps.baseUrl.",
  },
  {
    file: "scripts/leak-scan/rotate.ts",
    reason: "Requests append a taskPath variable to storeUrl.",
  },
];

const TS_CALL_RE =
  /`\$\{((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\}(\/(?:[A-Za-z0-9_\-/.:%]|\$\{[^}`]*\})*)/g;
const TS_METHOD_RE = /method:\s*["'](GET|POST|PATCH|PUT|DELETE)["']/;
const ENV_RE = /SHIPWRIGHT_TASK_STORE_URL/;

/**
 * Task-store calls a TypeScript script builds as `${ident}/path`, where
 * `ident` holds the task-store URL. A bare identifier is resolved through its
 * nearest earlier `const`/`let` declaration; with no such declaration (a
 * parameter or a property), the name must be bound from the env var in the
 * same file or be in STORE_URL_NAMES. The method comes from a `method:` option
 * in the request (default GET).
 */
export function extractScriptCalls(file: string, text: string): Call[] {
  if (!ENV_RE.test(text)) return [];
  const lines = text.split("\n");
  const bound = new Set(STORE_URL_NAMES);
  for (const ln of lines) {
    const m =
      /\b([A-Za-z_$][\w$]*)\s*(?::|=(?!=))[^:=]*SHIPWRIGHT_TASK_STORE_URL/.exec(
        ln,
      );
    if (m) bound.add(m[1]);
  }

  const isStore = (expr: string, line: number, depth = 0): boolean => {
    if (depth > 5) return false;
    const parts = expr.split(".");
    const name = parts[parts.length - 1];
    if (parts.length === 1) {
      const declRe = new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=`);
      for (let i = line - 1; i >= 0; i--) {
        if (!declRe.test(lines[i])) continue;
        const rhs = lines
          .slice(i, i + 3)
          .join("\n")
          .split(declRe)[1]
          .split(";")[0];
        if (ENV_RE.test(rhs)) return true;
        const refs = rhs.match(/(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*/g);
        // `deps.storeUrl.replace(...)`: try each prefix of the chain.
        return (refs ?? []).some((r) =>
          r
            .split(".")
            .map((_, k, a) => a.slice(0, k + 1).join("."))
            .some((c) => c !== name && isStore(c, i, depth + 1)),
        );
      }
    }
    return bound.has(name);
  };

  const calls: Call[] = [];
  lines.forEach((ln, i) => {
    for (const m of ln.matchAll(TS_CALL_RE)) {
      if (!isStore(m[1], i)) continue;
      const after = lines
        .slice(i, i + 4)
        .join("\n")
        .slice((m.index ?? 0) + m[0].length)
        .split(/\);/)[0];
      const method =
        TS_METHOD_RE.exec(after)?.[1] ??
        TS_METHOD_RE.exec(lines[i - 1] ?? "")?.[1] ??
        "GET";
      const path = m[2]
        .replace(/\/+$/, "")
        .replace(/(?<=[A-Za-z0-9_-])\$\{[^}]*\}/g, "")
        .replace(/\$\{[^}]*\}/g, "{}");
      calls.push({ file, method, path: path || "/" });
    }
  });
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
