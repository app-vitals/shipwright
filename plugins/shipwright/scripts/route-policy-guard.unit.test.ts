import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TASK_STORE_POLICY } from "@app-vitals/agent-admin/services";
import { Glob } from "bun";
import {
  HELPER_ROUTED,
  type PolicyShape,
  collectCalls,
  describeDenied,
  extractCalls,
  extractScriptCalls,
  findDenied,
  policyAllows,
} from "./route-policy-guard.ts";

const POLICY: PolicyShape = {
  methods: ["GET", "POST"],
  paths: ["/tasks", "/tasks/*"],
  rules: [{ method: "PUT", path: "/prs/*/x" }],
};

describe("extractCalls", () => {
  it("reads method and path, defaulting to GET", () => {
    expect(
      extractCalls("a.md", 'curl "$SHIPWRIGHT_TASK_STORE_URL/tasks/$ID"'),
    ).toEqual([{ file: "a.md", method: "GET", path: "/tasks/{}" }]);
  });
  it("joins backslash-continued curl lines", () => {
    const t =
      'curl -X PATCH \\\n -H "A: b" \\\n "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}/claim?x=1"';
    expect(extractCalls("a.md", t)).toEqual([
      { file: "a.md", method: "PATCH", path: "/tasks/{}/claim" },
    ]);
  });
  it("treats -d as POST and reads 'PUT url' prose", () => {
    expect(
      extractCalls("a", 'curl -d {} "\${SHIPWRIGHT_TASK_STORE_URL}/prs"')[0]
        .method,
    ).toBe("POST");
    expect(
      extractCalls("a", "PUT $SHIPWRIGHT_TASK_STORE_URL/prs/1/x")[0].method,
    ).toBe("PUT");
  });
});

describe("policy decisions", () => {
  it("allows listed method/path pairs and exact rules", () => {
    expect(policyAllows(POLICY, "GET", "/tasks/{}")).toBe(true);
    expect(policyAllows(POLICY, "PUT", "/prs/{}/x")).toBe(true);
  });
  it("denies other methods and paths, naming the call and policy file", () => {
    const denied = findDenied(
      [
        { file: "c.md", method: "DELETE", path: "/tasks/{}" },
        { file: "c.md", method: "GET", path: "/admin/x" },
      ],
      POLICY,
    );
    expect(denied).toHaveLength(2);
    expect(describeDenied(denied[0])).toContain("DELETE /tasks/{}");
    expect(describeDenied(denied[0])).toContain("default-credential-routes.ts");
  });
  it("skips excluded calls only in the excluded file or path", () => {
    const tokens = {
      file: "skills/task-store/SKILL.md",
      method: "POST",
      path: "/tokens",
    };
    expect(findDenied([tokens], POLICY)).toEqual([]);
    expect(
      findDenied([{ ...tokens, file: "skills/y/SKILL.md" }], POLICY),
    ).toHaveLength(1);
    expect(
      findDenied(
        [{ file: "z.md", method: "POST", path: "/system-crons/{}/fire" }],
        POLICY,
      ),
    ).toEqual([]);
  });
});

describe("the plugin as it stands", () => {
  it("makes only calls the agent package's TASK_STORE_POLICY allows", () => {
    const calls = collectCalls(join(import.meta.dir, ".."));
    expect(calls.length).toBeGreaterThan(20);
    expect(findDenied(calls, TASK_STORE_POLICY).map(describeDenied)).toEqual(
      [],
    );
  });
});

describe("against the real policy", () => {
  it("fails a new call the policy does not allow, naming it", () => {
    const calls = extractCalls(
      "commands/new.md",
      'curl -X DELETE "$SHIPWRIGHT_TASK_STORE_URL/tasks/$ID"',
    );
    const denied = findDenied(calls, TASK_STORE_POLICY);
    expect(denied.map(describeDenied)[0]).toContain(
      "commands/new.md: DELETE /tasks/{}",
    );
  });
});

describe("extractScriptCalls", () => {
  const env = 'const storeUrl = process.env.SHIPWRIGHT_TASK_STORE_URL ?? "";\n';
  it("reads template-literal base-URL calls with the method option", () => {
    const t = `${env}const base = storeUrl.replace(/\\/$/, "");\nawait fetch(\`\${base}/tasks/\${encodeURIComponent(id)}?x=1\`, {\n  method: "PATCH",\n});\n`;
    expect(extractScriptCalls("s.ts", t)).toEqual([
      { file: "s.ts", method: "PATCH", path: "/tasks/{}" },
    ]);
  });
  it("defaults to GET and resolves store names on parameters and properties", () => {
    const t = `// SHIPWRIGHT_TASK_STORE_URL\nawait f(\`\${deps.baseUrl}/prs?repo=\${r}\`, { headers });\n`;
    expect(extractScriptCalls("s.ts", t)).toEqual([
      { file: "s.ts", method: "GET", path: "/prs" },
    ]);
  });
  it("skips a base URL declared from another service", () => {
    const t = `${env}const baseUrl = (process.env.SHIPWRIGHT_API_URL ?? "").trim();\nawait f(\`\${baseUrl}/agents/\${id}/config\`);\n`;
    expect(extractScriptCalls("s.ts", t)).toEqual([]);
  });
  it("ignores files that never mention the task-store URL", () => {
    expect(extractScriptCalls("s.ts", `f(\`\${baseUrl}/tasks\`);`)).toEqual([]);
  });
  it("fails a new script call the real policy does not allow", () => {
    const t = `${env}await fetch(\`\${storeUrl}/tasks/\${id}\`, { method: "DELETE" });\n`;
    const denied = findDenied(
      extractCalls("scripts/new.ts", t),
      TASK_STORE_POLICY,
    );
    expect(denied.map(describeDenied)[0]).toContain(
      "scripts/new.ts: DELETE /tasks/{}",
    );
  });
});

describe("script coverage", () => {
  const pluginDir = join(import.meta.dir, "..");
  const scripts = [...new Glob("scripts/**/*.ts").scanSync(pluginDir)].filter(
    (f) => !/\.test\.ts$/.test(f) && !f.endsWith("route-policy-guard.ts"),
  );
  const readsEnv = (f: string) =>
    readFileSync(join(pluginDir, f), "utf8")
      .split("\n")
      .some(
        (l) =>
          l.includes("SHIPWRIGHT_TASK_STORE_URL") &&
          !/^\s*(\*|\/\/|\/\*)/.test(l),
      );
  const callsIn = (f: string) =>
    extractCalls(f, readFileSync(join(pluginDir, f), "utf8"));
  const routed = new Set(HELPER_ROUTED.map((h) => h.file));

  it("extracts a call from every script that reads the task-store URL", () => {
    const missed = scripts
      .filter((f) => readsEnv(f) && !routed.has(f) && callsIn(f).length === 0)
      .map(
        (f) =>
          `${f} reads SHIPWRIGHT_TASK_STORE_URL but no call was extracted; build URLs as \`\${baseUrl}/path\` or list it in HELPER_ROUTED`,
      );
    expect(missed).toEqual([]);
  });
  it("keeps HELPER_ROUTED to existing scripts with no extractable call", () => {
    for (const f of routed) {
      expect(scripts).toContain(f);
      expect(callsIn(f)).toEqual([]);
    }
  });
  it("extracts the cited script calls", () => {
    const calls = collectCalls(pluginDir).filter((c) => c.file.endsWith(".ts"));
    expect(calls).toContainEqual({
      file: "scripts/check-helpers.ts",
      method: "PATCH",
      path: "/tasks/{}",
    });
    expect(calls).toContainEqual({
      file: "scripts/agent-readiness-scorer.ts",
      method: "POST",
      path: "/readiness-snapshots",
    });
    expect(calls.some((c) => c.path.startsWith("/agents"))).toBe(false);
  });
});
