import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { KIND_LABELS } from "./classify.ts";
import { githubToken } from "./github-token.fixture.ts";
import {
  defaultRun,
  type RunCmd,
  sweepTranscripts,
  TOOLS,
  type Tool,
  unusable,
} from "./gitleaks.ts";
import { formatSummary, IGNORED_RULES, runPatrol } from "./patrol.ts";

// Assembled at runtime so no secret-shaped literal sits in the repo.
const FAKE = githubToken("aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0");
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
      new Response(JSON.stringify(b), {
        headers: { "Content-Type": "application/json" },
      });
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

const ABSENT = { status: null, error: new Error("ENOENT") };
/** As if `tool` were the only scanner installed. */
const only =
  (tool: Tool): RunCmd =>
  (cmd, args) =>
    cmd === tool.name ? defaultRun(cmd, args) : ABSENT;

const isMissing = (tool: Tool) => unusable(tool, defaultRun) !== undefined;
/**
 * Skipped where a tool is missing, except gitleaks in CI, which installs it: a
 * missing one must fail the run there.
 */
const skipReal = (tool: Tool) =>
  isMissing(tool) && !(process.env.CI && tool.name === "gitleaks");
const betterleaks = TOOLS.find((t) => t.name === "betterleaks") as Tool;
const gitleaks = TOOLS.find((t) => t.name === "gitleaks") as Tool;
const eachTool = TOOLS.map((tool) => [tool.name, tool] as const);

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
    // Found first on PATH, and not a v2: gitleaks is used.
    writeFileSync(join(bin, "betterleaks"), "#!/bin/sh\necho 1.10.1\n");
    chmodSync(join(bin, "betterleaks"), 0o755);
    writeFileSync(
      join(bin, "gitleaks"),
      `#!/bin/sh\nif [ "$1" = version ]; then echo 8.30.1; else printf '%s' '${report}'; fi\n`,
    );
    chmodSync(join(bin, "gitleaks"), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;

    const r = sweepTranscripts([file]);
    expect(r.skipped).toBeUndefined();
    expect(r.findings).toMatchObject([
      { rule: "stub-rule", file, line: 2, value: FAKE },
    ]);
  });
});

describe.each(eachTool)("key sweep (real %s)", (_name, tool) => {
  it.skipIf(skipReal(tool))(
    "reports a planted secret with rule, file, line, session and no value",
    async () => {
      const s = server();
      const logs: string[] = [];
      const r = await runPatrol({
        env: ENV,
        fetchFn: s.fetchFn,
        projectsDir: dir,
        runCmd: only(tool),
        log: (m) => logs.push(m),
      });
      expect(r.outcome).toBe("ok");
      expect(r.metrics.rules).toBeGreaterThan(0);
      const payload = (s.posted[0] as Record<string, any>[])[0] as Record<
        string,
        any
      >;
      expect(payload.hitl).toBe(true);
      expect(payload.metadata.leakPatrol.sessions).toEqual(["sess-fx"]);
      expect(payload.metadata.leakPatrol.locations[0].line).toBe(2);
      expect(payload.metadata.leakPatrol.locations[0].file).toContain(
        "sess-fx.jsonl",
      );
      const everything = JSON.stringify(s.posted) + logs.join("\n");
      expect(everything).not.toContain(FAKE);
      expect(everything).not.toContain(FAKE.slice(4));
    },
  );

  it.skipIf(skipReal(tool))(
    "numbers lines from 1 across a multi-line transcript",
    () => {
      const file = join(dir, "proj", "multi.jsonl");
      const hit = JSON.stringify({ message: `export GITHUB_TOKEN=${FAKE}` });
      const filler = JSON.stringify({ message: "nothing here" });
      writeFileSync(
        file,
        `${[hit, filler, filler, hit, filler, hit].join("\n")}\n`,
      );
      const r = sweepTranscripts([file], only(tool));
      expect(r.findings.map((f) => f.line).sort()).toEqual([1, 4, 6]);
      expect(r.findings.every((f) => f.value === FAKE)).toBe(true);
      expect(r.findings.every((f) => f.source === "other")).toBe(true);
    },
  );
});

describe("key sweep without a scanner", () => {
  it("prints a skip notice and still runs when no scanner is there", async () => {
    const s = server();
    const logs: string[] = [];
    const r = await runPatrol({
      env: ENV,
      fetchFn: s.fetchFn,
      projectsDir: dir,
      runCmd: () => ABSENT,
      log: (m) => logs.push(m),
    });
    expect(r.outcome).toBe("no_op");
    expect(logs.some((l) => l.includes("gitleaks not found"))).toBe(true);
  });
});

describe("the same keys with both tools (real binaries)", () => {
  const token = (length: number) =>
    "Zq7Rv2Kd9Wm4Xt6Bn1Yp8Lc3Hs5Jf0".repeat(4).slice(0, length);
  const hex = "9f3c1a7e5b2d8c4f6a0e".repeat(2);
  const signed = [
    Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url"),
    Buffer.from('{"sub":"4815162342","n":"x"}').toString("base64url"),
    token(43),
  ].join(".");
  const planted = [
    `export GITHUB_TOKEN=${FAKE}`,
    String(
      generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      }).privateKey,
    ).trim(),
    `T=${signed}`,
    `AWS_ACCESS_KEY_ID=${["AK", "IA", "Q7W2ERTYZXCVKBNM"].join("")}`,
    `//registry/:_authToken=${["np", "m_", token(36).toLowerCase()].join("")}`,
    ["xo", "xb-", "123456789012-1234567890123-", token(24)].join(""),
    ["sk", "_live_", token(24)].join(""),
    ["AI", "za", token(35)].join(""),
    `sourcegraph ${["sg", "p_", hex].join("")}`,
    Buffer.from(`export T=${FAKE}`).toString("base64"),
    `${FAKE} ${["betterleaks", "allow"].join(":")}`,
    `${FAKE} ${["gitleaks", "allow"].join(":")}`,
  ];
  const sweep = (tool: Tool, messages: string[]) => {
    const file = join(dir, "proj", "planted.jsonl");
    writeFileSync(
      file,
      messages.map((message) => JSON.stringify({ message })).join("\n"),
    );
    return sweepTranscripts([file], only(tool))
      .findings.map((f) => `${f.line} ${f.rule} ${f.value}`)
      .sort();
  };
  const skip = skipReal(betterleaks) || skipReal(gitleaks);

  it.skipIf(skip)("gives the same rule, line and value", () => {
    const found = sweep(betterleaks, planted);
    expect(found).toEqual(sweep(gitleaks, planted));
    expect(new Set(found.map((f) => Number.parseInt(f, 10)))).toEqual(
      // All but the line whose marker allows it.
      new Set(planted.map((_, i) => i + 1).filter((n) => n !== 12)),
    );
  });

  it.skipIf(skip)("differs where the v2 rules were corrected", () => {
    // A bare commit id is no longer a Sourcegraph token.
    expect(sweep(gitleaks, [`sourcegraph ${hex}`])).toHaveLength(1);
    expect(sweep(betterleaks, [`sourcegraph ${hex}`])).toEqual([]);
    // A token closed by a parenthesis is now found.
    expect(sweep(gitleaks, [`f(${signed})`])).toEqual([]);
    expect(sweep(betterleaks, [`f(${signed})`])).toEqual([`1 jwt ${signed}`]);
  });

  it.skipIf(skipReal(betterleaks))(
    "ignores settings that would hide findings",
    () => {
      const file = join(dir, "proj", "sess-fx.jsonl");
      const config = join(dir, "none.toml");
      writeFileSync(
        config,
        '[[rules]]\nid = "none"\ndescription = "x"\nregex = "zzzzzz"\nkeywords = ["zzzzzz"]\nconfidence = "low"\n',
      );
      process.env.BETTERLEAKS_CONFIG = config;
      try {
        expect(
          sweepTranscripts([file], only(betterleaks)).findings,
        ).toHaveLength(1);
      } finally {
        delete process.env.BETTERLEAKS_CONFIG;
      }
    },
  );

  it.skipIf(skipReal(betterleaks))(
    "has every rule id this patrol names",
    () => {
      const ids = (
        defaultRun("betterleaks", ["config", "show", "ids"]).stdout ?? ""
      )
        .split("\n")
        .map((l) => l.trim());
      for (const rule of [
        ...Object.keys(KIND_LABELS),
        ...IGNORED_RULES,
        "sourcegraph-access-token",
      ])
        expect(ids).toContain(rule);
    },
  );
});

describe.each(eachTool)(
  "sweep of only changed transcripts (real %s)",
  (_name, tool) => {
    const SINCE = "2026-02-01T00:00:00Z";
    const OLD = new Date("2026-01-01T00:00:00Z");
    const NEW = new Date("2026-02-02T00:00:00Z");

    function transcript(name: string, changed: Date, rows: object[]): string {
      const file = join(dir, "real", "proj", name);
      writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
      utimesSync(file, changed, changed);
      return realpathSync(file);
    }
    /** The transcripts folder, reached through a symlink. */
    const linked = () => join(dir, "linked");
    const hit = (timestamp?: Date) => ({
      ...(timestamp ? { timestamp: timestamp.toISOString() } : {}),
      message: `export GITHUB_TOKEN=${FAKE}`,
    });

    beforeEach(() => {
      mkdirSync(join(dir, "real", "proj"), { recursive: true });
      symlinkSync(join(dir, "real"), linked());
    });

    const patrol = (s: ReturnType<typeof server>, since?: string) =>
      runPatrol({
        env: ENV,
        fetchFn: s.fetchFn,
        projectsDir: linked(),
        runCmd: only(tool),
        since,
      });
    const places = (s: ReturnType<typeof server>) =>
      (s.posted[0] as Record<string, any>[]).flatMap((p) =>
        p.metadata.leakPatrol.locations.map(
          (l: { file: string; line: number }) => `${l.file}:${l.line}`,
        ),
      );

    it.skipIf(skipReal(tool))(
      "leaves out an unchanged file, scans a changed old one and reports real paths",
      async () => {
        // Without a timestamp: only leaving the file unread keeps it out.
        transcript("unchanged.jsonl", OLD, [hit()]);
        const changed = transcript("changed.jsonl", NEW, [hit(OLD), hit(NEW)]);
        const s = server();
        await patrol(s, SINCE);
        expect(places(s)).toEqual([`${changed}:2`]);
      },
    );

    it.skipIf(skipReal(tool))("reads every file with no last run", async () => {
      const a = transcript("a.jsonl", OLD, [hit()]);
      const b = transcript("b.jsonl", NEW, [hit()]);
      const s = server();
      await patrol(s);
      expect(places(s).sort()).toEqual([`${a}:1`, `${b}:1`]);
    });

    it.skipIf(skipReal(tool))(
      "reports nothing when no file changed",
      async () => {
        transcript("unchanged.jsonl", OLD, [hit()]);
        const s = server();
        expect((await patrol(s, SINCE)).outcome).toBe("no_op");
      },
    );

    it.skipIf(skipReal(tool))(
      "passes over a file that no longer exists",
      async () => {
        const a = transcript("a.jsonl", NEW, [hit()]);
        symlinkSync(join(dir, "gone"), join(dir, "real", "proj", "gone.jsonl"));
        const s = server();
        await patrol(s, SINCE);
        expect(places(s)).toEqual([`${a}:1`]);
      },
    );

    it.skipIf(skipReal(tool))(
      "fails, filing nothing, on a file that cannot be read",
      async () => {
        transcript("a.jsonl", NEW, [hit()]);
        // Reading a directory fails for any user, unlike a mode-000 file.
        mkdirSync(join(dir, "folder"));
        symlinkSync(join(dir, "folder"), join(dir, "real", "proj", "b.jsonl"));
        const s = server();
        await expect(patrol(s)).rejects.toThrow(/cannot read transcript/);
        expect(s.posted).toEqual([]);
      },
    );
  },
);

describe("gitleaks sweep: matches whose format proves them fake", () => {
  const git = (cwd: string, args: string[], input?: string) =>
    spawnSync("git", ["-C", cwd, ...args], {
      input,
      encoding: "utf8",
    }).stdout.trim();
  const damaged = FAKE.slice(0, -1) + (FAKE.endsWith("a") ? "b" : "a");
  const b64url = (v: string) => Buffer.from(v).toString("base64url");
  const jwt = (signatureBytes: number) =>
    [
      b64url(JSON.stringify({ alg: "HS256" })),
      b64url(JSON.stringify({ sub: "1" })),
      Buffer.alloc(signatureBytes, 7).toString("base64url"),
    ].join(".");
  const armor = (edge: string) => ["-----", edge, " PRIVATE KEY-----"].join("");
  const pem = (body: string) => `${armor("BEGIN")}\n${body}\n${armor("END")}`;

  it("drops and counts the proven fakes and files the rest", async () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, ["init", "-q"]);
    const oid = git(repo, ["hash-object", "-w", "--stdin"], "x\n");
    const realKey = String(
      generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      }).privateKey,
    ).trim();
    const sg = "sourcegraph-access-token";
    const short = "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn";
    const notAnObject = "9f3c1a7e5b2d8c4f6a0e".repeat(2);
    const wrappedJwt = jwt(32).slice(0, -10);
    const rows: [string, string, string][] = [
      ["github-pat", FAKE, `GH=${FAKE}`],
      ["github-pat", damaged, `GH=${damaged}`],
      // The start of a longer token, which the rule cuts off.
      ["github-pat", damaged, `GH=${damaged}Q7w2E9r4`],
      ["private-key", realKey, realKey],
      ["private-key", pem(short), pem(short)],
      ["jwt", jwt(32), `T=${jwt(32)}`],
      ["jwt", jwt(6), `T=${jwt(6)}`],
      // Wrapped: the signature ends on the next line.
      ["jwt", wrappedJwt, `T=${wrappedJwt}\n${jwt(32).slice(-10)}`],
      [sg, oid, `sourcegraph ${oid}`],
      [sg, notAnObject, `sourcegraph ${notAnObject}`],
    ];
    const file = join(dir, "proj", "mixed.jsonl");
    writeFileSync(
      file,
      rows
        .map((r) => JSON.stringify({ sessionId: "mixed", message: r[2] }))
        .join("\n"),
    );
    // As gitleaks reports it: the match as the file holds it.
    const report = JSON.stringify(
      rows.map(([RuleID, value], i) => ({
        RuleID,
        Secret: JSON.stringify(value).slice(1, -1),
        File: file,
        StartLine: i + 1,
      })),
    );
    const s = server();
    const r = await runPatrol({
      env: ENV,
      fetchFn: s.fetchFn,
      projectsDir: join(dir, "proj"),
      repoDirs: () => [repo],
      runCmd: (cmd, args) =>
        cmd === "gitleaks"
          ? { status: 0, stdout: args[0] === "version" ? "8.30.1" : report }
          : ABSENT,
    });

    expect(r.metrics).toMatchObject({
      dropped: 4,
      dropped_bad_checksum: 1,
      dropped_bad_private_key: 1,
      dropped_bad_jwt: 1,
      dropped_git_object: 1,
    });
    expect(formatSummary(r)).toContain(
      "4 dropped (bad_checksum 1, bad_private_key 1, bad_jwt 1, git_object 1)",
    );
    const filed = (s.posted[0] as Record<string, any>[]).map((p) => [
      p.metadata.leakPatrol.rule,
      p.metadata.leakPatrol.locations
        .map((l: { line: number }) => l.line)
        .sort((a: number, b: number) => a - b),
    ]);
    expect(filed.sort()).toEqual([
      ["github-pat", [1, 3]],
      ["jwt", [6, 8]],
      ["private-key", [4]],
      [sg, [10]],
    ]);
  });
});
