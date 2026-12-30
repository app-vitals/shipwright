import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gitleaksUnusable, sweepTranscripts } from "./gitleaks.ts";
import { runPatrol } from "./patrol.ts";

// Assembled at runtime so no secret-shaped literal sits in the repo.
const FAKE = ["ghp", "_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join("");
const ENV = {
  SHIPWRIGHT_API_URL: "https://api.test",
  SHIPWRIGHT_AGENT_ID: "agent-1",
  SHIPWRIGHT_AGENT_API_KEY: "agent-key-0000",
  SHIPWRIGHT_TASK_STORE_URL: "https://store.test",
  SHIPWRIGHT_TASK_STORE_TOKEN: "store-token-0000",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leak-gl-"));
  mkdirSync(join(dir, "proj"));
  writeFileSync(
    join(dir, "proj", "sess-fx.jsonl"),
    `${JSON.stringify({ sessionId: "sess-fx", message: "hello" })}\n${JSON.stringify({ sessionId: "sess-fx", message: `export GITHUB_TOKEN=${FAKE}` })}\n`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function server() {
  const posted: unknown[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
    if (u.pathname.endsWith("/envs")) return json({ secretKeys: [] });
    if (u.pathname.endsWith("/crons")) return json([]);
    if (u.pathname === "/tasks") return json({ tasks: [] });
    if (u.pathname === "/tasks/bulk") {
      posted.push(JSON.parse(String(init?.body)));
      return json({});
    }
    return new Response("nf", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, posted };
}

describe("gitleaks sweep (default runner, stub binary)", () => {
  const path = process.env.PATH;
  afterEach(() => {
    process.env.PATH = path;
  });

  it("reads the version and the report from the stdout of gitleaks on PATH", () => {
    const file = join(dir, "proj", "sess-fx.jsonl");
    const report = JSON.stringify([
      { RuleID: "stub-rule", Secret: FAKE, File: file, StartLine: 2 },
    ]);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gitleaks"),
      `#!/bin/sh\nif [ "$1" = version ]; then echo 8.30.1; else printf '%s' '${report}'; fi\n`,
    );
    chmodSync(join(bin, "gitleaks"), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;

    const r = sweepTranscripts(dir, [file]);
    expect(r.skipped).toBeUndefined();
    expect(r.findings).toMatchObject([
      { rule: "stub-rule", file, line: 2, value: FAKE },
    ]);
  });
});

describe("gitleaks sweep (real binary)", () => {
  it.skipIf(gitleaksUnusable() !== undefined)("reports a planted secret with rule, file, line, session and no value", async () => {
    const s = server();
    const logs: string[] = [];
    const r = await runPatrol({
      env: ENV,
      fetchFn: s.fetchFn,
      projectsDir: dir,
      log: (m) => logs.push(m),
    });
    expect(r.outcome).toBe("ok");
    expect(r.metrics.rules).toBeGreaterThan(0);
    const payload = (s.posted[0] as Record<string, any>[])[0] as Record<string, any>;
    expect(payload.hitl).toBe(true);
    expect(payload.metadata.leakPatrol.sessions).toEqual(["sess-fx"]);
    expect(payload.metadata.leakPatrol.locations[0].line).toBe(2);
    expect(payload.metadata.leakPatrol.locations[0].file).toContain("sess-fx.jsonl");
    const everything = JSON.stringify(s.posted) + logs.join("\n");
    expect(everything).not.toContain(FAKE);
    expect(everything).not.toContain(FAKE.slice(4));
  });

  it.skipIf(gitleaksUnusable() !== undefined)("numbers lines from 1 across a multi-line transcript", () => {
    const file = join(dir, "proj", "multi.jsonl");
    const hit = JSON.stringify({ message: `export GITHUB_TOKEN=${FAKE}` });
    const filler = JSON.stringify({ message: "nothing here" });
    writeFileSync(file, `${[hit, filler, filler, hit, filler, hit].join("\n")}\n`);
    const r = sweepTranscripts(dir, [file]);
    expect(r.findings.map((f) => f.line).sort()).toEqual([1, 4, 6]);
    expect(r.findings.every((f) => f.value === FAKE)).toBe(true);
    expect(r.findings.every((f) => f.source === "other")).toBe(true);
  });

  it("prints a skip notice and still runs when gitleaks is absent", async () => {
    const s = server();
    const logs: string[] = [];
    const r = await runPatrol({
      env: ENV,
      fetchFn: s.fetchFn,
      projectsDir: dir,
      runCmd: () => ({ status: null, error: new Error("ENOENT") }),
      log: (m) => logs.push(m),
    });
    expect(r.outcome).toBe("no_op");
    expect(logs.some((l) => l.includes("gitleaks not found"))).toBe(true);
  });
});
