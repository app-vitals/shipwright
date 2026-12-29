/**
 * The review's pattern gate, run through its CLI entry point with an injected
 * task-store fetch double, and against real pattern-check output.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main as judgments } from "./candidate-judgments.ts";
import { main } from "./review-pattern-gate.ts";

const REPO = "acme/widgets";
const TOKEN = "test-token-value";
const NOW = new Date("2026-12-29T00:00:00.000Z");
const LINE = 'if (user.role === "owner") {';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Row {
  fingerprint: string;
  status: string;
  detail: Record<string, unknown>;
}
interface Hit {
  file: string;
  line: number;
  lines?: number[];
  snippet: string;
}

const hit = (file: string, lines: number[], snippet = LINE): Hit => ({
  file,
  line: lines[0],
  lines,
  snippet,
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "review-pattern-gate-"));
  dirs.push(dir);
  const rows: Row[] = [];
  const state = { status: 200 };
  const output: string[] = [];
  const deps = {
    fetchFn: (async (_url: string, init?: RequestInit) => {
      if (state.status !== 200)
        return new Response("{}", { status: state.status });
      if (init?.method !== "POST") return Response.json({ findings: rows });
      const { findings } = JSON.parse(String(init.body));
      rows.push(...findings);
      return Response.json({ findings });
    }) as unknown as typeof fetch,
    clock: { now: () => NOW },
    env: {
      SHIPWRIGHT_TASK_STORE_URL: "http://store.test/",
      SHIPWRIGHT_TASK_STORE_TOKEN: TOKEN,
      SHIPWRIGHT_AGENT_ID: "agent-1",
    },
    print: (s: string) => output.push(s),
    warn: (s: string) => output.push(s),
  };
  const path = (name: string) => join(dir, name);
  const write = (name: string, value: unknown) =>
    writeFileSync(path(name), JSON.stringify(value));
  const call = async (fn: typeof main, args: string[]) => {
    output.length = 0;
    const code = await fn(args, deps);
    const text = output.join("\n");
    return { code, text, out: code === 0 ? JSON.parse(text) : undefined };
  };
  return {
    rows,
    state,
    path,
    write,
    check: (o: { enforced?: Hit[]; candidates?: Hit[] }) =>
      write("check.json", {
        patterns: [{ id: "acme/no-eval", new: o.enforced ?? [], known: [] }],
        candidates: [{ id: "acme/role-names", hits: o.candidates ?? [] }],
      }),
    gate: (decisions?: unknown) => {
      const args = [path("check.json"), "--repo", REPO];
      if (decisions !== undefined) {
        write("decisions.json", decisions);
        args.push("--decisions", path("decisions.json"));
      }
      return call(main, args);
    },
    raw: (...args: string[]) => call(main, args),
    /** What the patrol would ask about, given the stored dismissals. */
    patrolPending: async (hits: Hit[]) => {
      write("patrol.json", {
        candidates: [
          {
            id: "acme/role-names",
            hits: hits.flatMap((h) =>
              (h.lines ?? []).map((line) => ({ ...h, line })),
            ),
          },
        ],
      });
      return (
        await call(judgments, ["pending", path("patrol.json"), "--repo", REPO])
      ).out;
    },
  };
}

const dismiss = (fingerprint: string, reason = "display only") => ({
  fingerprint,
  decision: "dismissed",
  reason,
});

describe("review-pattern-gate", () => {
  it("is approvable with no hits", async () => {
    const s = setup();
    s.check({});
    expect((await s.gate()).out).toMatchObject({
      approvable: true,
      undecided: [],
    });
  });

  it("lists every introduced hit, enforced and candidate, as undecided", async () => {
    const s = setup();
    s.check({
      enforced: [hit("src/b.ts", [1], "eval(1);")],
      candidates: [hit("src/a.ts", [3])],
    });
    const { out, text } = await s.gate();
    expect(out.approvable).toBe(false);
    expect(
      out.undecided.map((u: { patternId: string }) => u.patternId),
    ).toEqual(["acme/no-eval", "acme/role-names"]);
    expect(text).not.toContain("eval(1)");
    expect(text).not.toContain("user.role");
    expect(s.rows).toEqual([]);
  });

  it("stays unapprovable while one hit has no decision", async () => {
    const s = setup();
    s.check({ candidates: [hit("src/a.ts", [3]), hit("src/b.ts", [4])] });
    const [a] = (await s.gate()).out.undecided;
    const { out } = await s.gate([dismiss(a.fingerprint)]);
    expect(out.approvable).toBe(false);
    expect(out.undecided).toHaveLength(1);
    expect(out.undecided[0].file).toBe("src/b.ts");
  });

  it("is approvable once every hit is dismissed with a reason", async () => {
    const s = setup();
    s.check({ candidates: [hit("src/a.ts", [3])] });
    const [a] = (await s.gate()).out.undecided;
    const { out } = await s.gate([dismiss(a.fingerprint)]);
    expect(out.approvable).toBe(true);
    expect(out.report).toEqual(["- acme/role-names src/a.ts:3 — display only"]);
  });

  it("is not approvable while a hit is a finding", async () => {
    const s = setup();
    s.check({ candidates: [hit("src/a.ts", [3])] });
    const [a] = (await s.gate()).out.undecided;
    const { out } = await s.gate([
      { fingerprint: a.fingerprint, decision: "finding" },
    ]);
    expect(out.approvable).toBe(false);
    expect(out.undecided).toEqual([]);
    expect(out.findings).toMatchObject([{ file: "src/a.ts", lines: [3] }]);
    // Stored as resolved: no older dismissal settles the line, no row stays open.
    expect(s.rows).toMatchObject([{ status: "resolved" }]);
  });

  it("saves a dismissal that covers every copy, so the patrol does not ask again", async () => {
    const s = setup();
    // One copy is introduced; the file already had another at line 9.
    const introduced = hit("src/a.ts", [3, 9]);
    s.check({ candidates: [introduced] });
    const [a] = (await s.gate()).out.undecided;
    expect(a.lines).toEqual([3, 9]);
    expect(
      (await s.gate([dismiss(a.fingerprint)])).out.dismissed,
    ).toMatchObject([{ saved: true }]);
    const pending = await s.patrolPending([introduced]);
    expect(pending.toJudge).toEqual([]);
    expect(pending.stillDismissed).toHaveLength(1);
    expect(
      (await s.patrolPending([hit("src/a.ts", [3, 9, 12])])).toJudge,
    ).toHaveLength(1);
    expect(JSON.stringify(s.rows)).not.toContain("user.role");
  });

  it("counts two introduced copies of a line as one hit", async () => {
    const s = setup();
    s.check({
      candidates: [
        hit("src/a.ts", [3, 9]),
        { ...hit("src/a.ts", [3, 9]), line: 9 },
      ],
    });
    const { out } = await s.gate();
    expect(out.undecided).toHaveLength(1);
    expect(out.undecided[0].lines).toEqual([3, 9]);
  });

  it("asks about a hit the store already holds a dismissal for", async () => {
    const s = setup();
    s.check({ candidates: [hit("src/a.ts", [3])] });
    const [a] = (await s.gate()).out.undecided;
    await s.gate([dismiss(a.fingerprint)]);
    expect((await s.gate()).out.approvable).toBe(false);
  });

  it("keeps the decision when the dismissal cannot be saved, and says so", async () => {
    const s = setup();
    s.check({ candidates: [hit("src/a.ts", [3])] });
    const [a] = (await s.gate()).out.undecided;
    s.state.status = 503;
    const { out } = await s.gate([dismiss(a.fingerprint)]);
    expect(out.approvable).toBe(true);
    expect(out.error).toContain("HTTP 503");
    expect(out.report[0]).toContain("(not saved)");
  });

  it("refuses an invalid decision list and saves nothing", async () => {
    const s = setup();
    s.check({
      candidates: [
        hit("src/a.ts", [3], 'const k = "hunter2-value";'),
        hit("src/b.ts", [4]),
      ],
    });
    const [a, b] = (await s.gate()).out.undecided;
    const bad: [unknown, string][] = [
      [
        [dismiss(b.fingerprint), dismiss(a.fingerprint, " ")],
        "reason is required",
      ],
      [
        [{ fingerprint: a.fingerprint, decision: "dismissed" }],
        "reason is required",
      ],
      [[dismiss(a.fingerprint, "it is hunter2-value")], "may be a secret"],
      [[dismiss(a.fingerprint), dismiss(a.fingerprint)], "more than one"],
      [[dismiss("candidate-unknown")], "not a hit of this review"],
      [[{ fingerprint: a.fingerprint, decision: "ok" }], "decision must be"],
      [[null], "not a hit of this review"],
      [{}, "expected an array"],
    ];
    for (const [decisions, problem] of bad) {
      const r = await s.gate(decisions);
      expect(r.code).toBe(1);
      expect(r.text).toContain(problem);
      expect(r.text).not.toContain("hunter2");
    }
    expect(s.rows).toEqual([]);
  });

  it("fails closed on a missing, unreadable or incomplete check file", async () => {
    const s = setup();
    expect((await s.raw(s.path("none.json"), "--repo", REPO)).code).toBe(1);
    writeFileSync(s.path("check.json"), "secret-text");
    const r = await s.gate();
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("secret-text");
    for (const doc of [null, {}, { patterns: [] }]) {
      s.write("check.json", doc);
      expect((await s.gate()).code).toBe(1);
    }
    // Hits from a run without --base name no copies.
    s.check({ candidates: [{ file: "src/a.ts", line: 3, snippet: LINE }] });
    expect((await s.gate()).text).toContain("--base");
  });

  it("does not block on patterns that did not load", async () => {
    const s = setup();
    s.write("check.json", {
      error: "invalid patterns",
      errors: ["x"],
      loadError: true,
    });
    expect((await s.gate()).out).toMatchObject({
      approvable: true,
      patternsNotLoaded: true,
    });
  });

  it("does not approve when pattern-check crashed", async () => {
    const s = setup();
    s.write("check.json", { error: "EISDIR", errors: ["EISDIR"] });
    const res = await s.gate();
    expect(res.code).toBe(1);
    expect(res.text).toContain("no hit was checked");
  });

  it("exits 2 on bad usage", async () => {
    const s = setup();
    s.check({});
    expect((await s.raw()).code).toBe(2);
    expect((await s.raw(s.path("check.json"))).code).toBe(2);
    expect((await s.raw(s.path("check.json"), "--repo", "x")).code).toBe(2);
  });

  it("reads real pattern-check --base output, agreeing with a full patrol run", async () => {
    const s = setup();
    const repo = s.path("repo");
    const put = (rel: string, text: string) => {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), text);
    };
    // Without GIT_*, so a git hook cannot redirect the fixture.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
    );
    const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const git = (...args: string[]) =>
      expect(
        spawnSync("git", ["-C", repo, ...id, ...args], { env }).status,
      ).toBe(0);
    put(
      ".shipwright/patterns/role-names.yml",
      'id: role-names\nkind: candidate\ndescription: d\ndetector:\n  type: forbidden-pattern\n  pattern: "role ==="\npaths: ["src/**/*.ts"]\nseverity: high\nroute: review\n',
    );
    put("src/a.ts", `${LINE}\n}\n`);
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "--no-verify", "--no-gpg-sign", "-m", "base");
    put("src/a.ts", `${LINE}\n}\n${LINE}\n}\n`);
    const run = (name: string, ...args: string[]) => {
      const r = spawnSync("bun", [
        join(import.meta.dir, "pattern-check.ts"),
        "--no-defaults",
        "--repo",
        repo,
        ...args,
      ]);
      writeFileSync(s.path(name), r.stdout);
      return s.path(name);
    };
    run("check.json", "--base", "HEAD");
    const [a] = (await s.gate()).out.undecided;
    expect(a.lines).toEqual([1, 3]);
    await s.gate([dismiss(a.fingerprint)]);
    const full = run("full.json");
    expect(readFileSync(full, "utf8")).toContain("role ===");
    const out: string[] = [];
    await judgments(["pending", full, "--repo", REPO], {
      fetchFn: (async () =>
        Response.json({ findings: s.rows })) as unknown as typeof fetch,
      clock: { now: () => NOW },
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
        SHIPWRIGHT_TASK_STORE_TOKEN: TOKEN,
        SHIPWRIGHT_AGENT_ID: "agent-1",
      },
      print: (t) => out.push(t),
      warn: (t) => out.push(t),
    });
    expect(JSON.parse(out.join("")).toJudge).toEqual([]);
  });
});
