/**
 * The task-store boundary and CLI of candidate-judgments.ts. The store is an
 * injected fetch double that behaves like the real /patrol-findings routes
 * (keyset pages, upsert by fingerprint, replays left unchanged).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Deps, main } from "./candidate-judgments.ts";

const REPO = "acme/widgets";
const TOKEN = "test-token-value";
const DAY = 86_400_000;
const START = new Date("2026-12-29T00:00:00.000Z").getTime();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Row {
  fingerprint: string;
  status: string;
  lastSeen: string;
  detail: Record<string, unknown>;
}

function setup(opts: { env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "candidate-judgments-"));
  dirs.push(dir);
  const rows: Row[] = [];
  const requests: { method: string; url: URL; body?: unknown }[] = [];
  const state = { now: START, getStatus: 200, postStatus: 200, pageSize: 200 };
  const fetchFn = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body });
    if (method === "GET" && url.pathname === "/patrol-findings") {
      if (state.getStatus !== 200)
        return new Response("{}", { status: state.getStatus });
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const end = start + state.pageSize;
      return Response.json({
        findings: rows.slice(start, end),
        nextCursor: end < rows.length ? String(end) : null,
      });
    }
    if (method === "POST" && url.pathname === "/patrol-findings/batch") {
      if (state.postStatus !== 200)
        return new Response("{}", { status: state.postStatus });
      if (body.findings.length > 500)
        return new Response("{}", { status: 400 });
      const written = body.findings.map((f: Row) => {
        const prev = rows.find((r) => r.fingerprint === f.fingerprint);
        if (!prev) {
          const created = { ...f, lastSeen: body.observedAt };
          rows.push(created);
          return created;
        }
        if (body.observedAt > prev.lastSeen)
          Object.assign(prev, f, { lastSeen: body.observedAt });
        return prev;
      });
      return Response.json({ findings: written });
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;

  const output: string[] = [];
  const deps: Deps = {
    fetchFn,
    clock: { now: () => new Date(state.now) },
    env: {
      SHIPWRIGHT_TASK_STORE_URL: "http://store.test/",
      SHIPWRIGHT_TASK_STORE_TOKEN: TOKEN,
      SHIPWRIGHT_AGENT_ID: "agent-1",
      ...opts.env,
    },
    print: (s) => output.push(s),
    warn: (s) => output.push(s),
  };
  const path = (name: string) => join(dir, name);
  const write = (name: string, value: unknown) =>
    writeFileSync(path(name), JSON.stringify(value));
  const cli = async (...args: string[]) => {
    output.length = 0;
    const code = await main(args, deps);
    return { code, text: output.join("\n") };
  };
  return {
    rows,
    requests,
    state,
    path,
    write,
    setHits: (hits: [string, number, string][]) =>
      write("check.json", {
        candidates: [
          {
            id: "acme/role-names",
            severity: "high",
            route: "review",
            hits: hits.map(([file, line, snippet]) => ({
              file,
              line,
              snippet,
            })),
          },
        ],
      }),
    pending: async () => {
      const r = await cli("pending", path("check.json"), "--repo", REPO);
      writeFileSync(path("pending.json"), r.text);
      return { ...r, out: JSON.parse(r.text) };
    },
    apply: async (...extra: string[]) => {
      const r = await cli(
        "apply",
        path("check.json"),
        "--pending",
        path("pending.json"),
        "--verdicts",
        path("verdicts.json"),
        "--repo",
        REPO,
        ...extra,
      );
      return { ...r, out: r.code === 0 ? JSON.parse(r.text) : undefined };
    },
    cli,
  };
}

const LINE = 'if (user.role === "owner") {';
const HIT: [string, number, string] = ["src/a.ts", 3, LINE];

/** Judge everything pending as dismissed and apply. */
async function dismissAll(s: ReturnType<typeof setup>, ...extra: string[]) {
  const { out } = await s.pending();
  s.write(
    "verdicts.json",
    out.toJudge.map((c: { fingerprint: string }) => ({
      fingerprint: c.fingerprint,
      verdict: "dismissed",
      reason: "display only",
    })),
  );
  return s.apply(...extra);
}

/** Judge everything pending as real and apply. */
async function judgeAllReal(s: ReturnType<typeof setup>, ...extra: string[]) {
  const { out } = await s.pending();
  s.write(
    "verdicts.json",
    out.toJudge.map((c: { fingerprint: string }) => ({
      fingerprint: c.fingerprint,
      verdict: "real",
      reason: "the handler decides access itself",
      risk: "a new route can miss the check",
      fix: "obvious",
      changes: [],
    })),
  );
  return s.apply(...extra);
}

describe("candidate-judgments CLI", () => {
  it("saves a dismissal with reason and date, and does not ask again for 90 days", async () => {
    const s = setup();
    s.setHits([HIT]);
    const applied = await dismissAll(s);
    expect(applied.code).toBe(0);
    expect(applied.out.report).toEqual([
      "- acme/role-names src/a.ts:3 — display only",
    ]);
    expect(applied.out.skippedRules).toEqual([]);
    const post = s.requests.find((r) => r.method === "POST")?.body;
    expect(post).toEqual({
      cronId: "entropy-patrol",
      repo: REPO,
      observedAt: new Date(START).toISOString(),
      findings: [
        {
          fingerprint: expect.stringMatching(/^candidate-[0-9a-f]{64}$/),
          status: "suppressed",
          detail: {
            kind: "candidate-dismissal",
            rule: "acme/role-names",
            file: "src/a.ts",
            lines: [3],
            occurrences: 1,
            reason: "display only",
            dismissedAt: new Date(START).toISOString(),
          },
        },
      ],
    });

    s.state.now = START + 89 * DAY;
    const later = (await s.pending()).out;
    expect(later.toJudge).toEqual([]);
    expect(later.stillDismissed).toHaveLength(1);

    s.state.now = START + 90 * DAY;
    expect((await s.pending()).out.toJudge).toHaveLength(1);
    // a renewed dismissal restarts the 90 days
    await dismissAll(s);
    s.state.now += DAY;
    expect((await s.pending()).out.toJudge).toEqual([]);
  });

  it("a candidate judged real ends the earlier dismissal of that line", async () => {
    const s = setup();
    s.setHits([HIT]);
    await dismissAll(s);

    // An identical copy appears later, is judged real, then one copy goes.
    s.state.now += DAY;
    s.setHits([HIT, ["src/a.ts", 9, LINE]]);
    const pending = JSON.parse(
      (await s.cli("pending", s.path("check.json"), "--repo", REPO)).text,
    );
    s.write("pending.json", pending);
    s.write("verdicts.json", [
      {
        fingerprint: pending.toJudge[0].fingerprint,
        verdict: "real",
        reason: "the new copy grants access",
        risk: "anyone with the role gets in",
        fix: "unclear",
        changes: ["access"],
      },
    ]);
    const applied = await s.cli(
      "apply",
      s.path("check.json"),
      "--repo",
      REPO,
      "--pending",
      s.path("pending.json"),
      "--verdicts",
      s.path("verdicts.json"),
    );
    expect(applied.code).toBe(0);
    // Not `open`: nothing would close the row, and readiness fails on stale ones.
    expect(s.rows.map((r) => r.status)).toEqual(["resolved"]);

    s.setHits([HIT]);
    const after = JSON.parse(
      (await s.cli("pending", s.path("check.json"), "--repo", REPO)).text,
    );
    expect(after.toJudge).toHaveLength(1);
    expect(after.stillDismissed).toEqual([]);
  });

  it("asks again when the line changes", async () => {
    const s = setup();
    s.setHits([HIT]);
    await dismissAll(s);
    s.state.now += DAY;
    s.setHits([["src/a.ts", 3, `${LINE} // changed`]]);
    expect((await s.pending()).out.toJudge).toHaveLength(1);
  });

  it("reads every page of dismissals", async () => {
    const s = setup();
    s.setHits(
      [1, 2, 3, 4, 5].map((n) => [`src/${n}.ts`, 1, LINE] as typeof HIT),
    );
    await dismissAll(s);
    s.state.pageSize = 2;
    const { out } = await s.pending();
    expect(out.stillDismissed).toHaveLength(5);
    const get = s.requests.filter((r) => r.method === "GET").slice(-3);
    expect(get.map((r) => r.url.searchParams.get("cursor"))).toEqual([
      null,
      "2",
      "4",
    ]);
    expect(get[0].url.searchParams.get("status")).toBe("suppressed");
  });

  it("saves more than one batch", async () => {
    const s = setup();
    s.setHits(
      Array.from(
        { length: 501 },
        (_, n) => [`src/${n}.ts`, 1, LINE] as typeof HIT,
      ),
    );
    expect((await dismissAll(s)).code).toBe(0);
    expect(s.rows).toHaveLength(501);
  });

  it("holds every candidate as unjudged when the store cannot be read", async () => {
    const s = setup();
    s.setHits([HIT]);
    s.state.getStatus = 500;
    const { code, out } = await s.pending();
    expect(code).toBe(0);
    expect(out.toJudge).toEqual([]);
    expect(out.error).toContain("HTTP 500");
    s.write("verdicts.json", []);
    const applied = (await s.apply()).out;
    expect(applied.unjudged).toHaveLength(1);
    expect(applied.error).toContain("HTTP 500");
    expect(applied.skippedRules).toContain("pattern:acme/role-names");
    expect(applied.skippedRules).toContain("pattern:acme/role-names.plan");
  });

  it("keeps the rule skipped when the dismissal could not be saved", async () => {
    const s = setup();
    s.setHits([HIT]);
    s.state.postStatus = 503;
    const { code, out } = await dismissAll(s);
    expect(code).toBe(0);
    expect(out.error).toContain("HTTP 503");
    expect(out.dismissed[0].saved).toBe(false);
    expect(out.report[0]).toContain("not saved");
    expect(out.skippedRules).toContain("pattern:acme/role-names");
  });

  it("--no-save writes nothing to the store and keeps the rule skipped", async () => {
    const s = setup();
    s.setHits([HIT]);
    const { out } = await dismissAll(s, "--no-save");
    expect(s.requests.every((r) => r.method === "GET")).toBe(true);
    expect(out.report[0]).toContain("display only");
    expect(out.error).toBeUndefined();
    expect(out.skippedRules).toContain("pattern:acme/role-names");
  });

  it("--no-save writes nothing for a candidate judged real", async () => {
    const s = setup();
    s.setHits([HIT]);
    const { out } = await judgeAllReal(s, "--no-save");
    expect(out.findings).toHaveLength(1);
    expect(s.requests.every((r) => r.method === "GET")).toBe(true);
    expect(out.error).toBeUndefined();
    expect(out.skippedRules).toEqual([]);
  });

  it("keeps the rule skipped when an earlier dismissal could not be cleared", async () => {
    const s = setup();
    s.setHits([HIT]);
    s.state.postStatus = 503;
    const { code, out } = await judgeAllReal(s);
    expect(code).toBe(0);
    expect(out.findings).toHaveLength(1);
    expect(out.error).toContain("could not be cleared");
    expect(out.error).toContain("HTTP 503");
    expect(out.skippedRules).toEqual([
      "pattern:acme/role-names",
      "pattern:acme/role-names.review",
      "pattern:acme/role-names.plan",
    ]);
  });

  it("saves nothing when any verdict is invalid", async () => {
    const s = setup();
    s.setHits([HIT, ["src/b.ts", 1, LINE]]);
    const { out } = await s.pending();
    s.write("verdicts.json", [
      {
        fingerprint: out.toJudge[0].fingerprint,
        verdict: "dismissed",
        reason: "fine",
      },
      { fingerprint: out.toJudge[1].fingerprint, verdict: "dismissed" },
    ]);
    const r = await s.apply();
    expect(r.code).toBe(1);
    expect(r.text).toContain("invalid verdicts");
    expect(s.rows).toEqual([]);
  });

  it("never prints the matched line, the token or unparsable input", async () => {
    const s = setup();
    s.setHits([HIT]);
    expect((await s.pending()).text).not.toContain("user.role");
    writeFileSync(s.path("verdicts.json"), "hunter2-not-json");
    const r = await s.apply();
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("hunter2");
    expect(r.text).not.toContain(TOKEN);
    expect(JSON.stringify(s.rows)).not.toContain("user.role");
  });

  it("names the account for an admin token and refuses to save without one", async () => {
    const admin = setup({
      env: { SHIPWRIGHT_AGENT_ID: "", SHIPWRIGHT_ACCOUNT_ID: "acct-1" },
    });
    admin.setHits([HIT]);
    await dismissAll(admin);
    expect(admin.requests[0].url.searchParams.get("accountId")).toBe("acct-1");
    expect(admin.requests[1].body).toMatchObject({ accountId: "acct-1" });

    const none = setup({ env: { SHIPWRIGHT_AGENT_ID: "" } });
    none.setHits([HIT]);
    const { out } = await dismissAll(none);
    expect(out.error).toContain("SHIPWRIGHT_ACCOUNT_ID");
    expect(out.skippedRules).toContain("pattern:acme/role-names");
  });

  it("refuses a pending file from another repo and bad usage", async () => {
    const s = setup();
    s.setHits([HIT]);
    await s.pending();
    const other = JSON.parse(readFileSync(s.path("pending.json"), "utf8"));
    s.write("pending.json", { ...other, repo: "acme/other" });
    s.write("verdicts.json", []);
    expect((await s.apply()).code).toBe(1);
    expect((await s.cli("judge")).code).toBe(2);
    expect((await s.cli("pending", s.path("check.json"))).code).toBe(2);
    expect(
      (await s.cli("apply", s.path("check.json"), "--repo", REPO)).code,
    ).toBe(2);
  });

  it("prints an empty result when pattern-check listed no candidates", async () => {
    const s = setup();
    s.write("check.json", { error: "invalid patterns", errors: [] });
    const { code, out } = await s.pending();
    expect(code).toBe(0);
    expect(out.toJudge).toEqual([]);
  });
});
