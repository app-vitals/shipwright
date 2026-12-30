import { describe, expect, it } from "bun:test";
import failedRun from "./fixtures/knip-failed.json";
import okOutput from "./fixtures/knip-ok.json";
import {
  type CommandResult,
  KNIP_VERSION,
  parseKnipReport,
  type RunOptions,
  type ScanDeps,
  scanRepo,
} from "./knip-candidates";

const OK: CommandResult = {
  exitCode: 1,
  stdout: JSON.stringify(okOutput),
  stderr: "",
};

interface Call {
  cmd: string[];
  opts: RunOptions;
}

/** A JS repo with `present` root files; each command pops the next result. */
function deps(
  results: Array<CommandResult | Error>,
  present: string[] = ["package.json", "node_modules"],
  env: Record<string, string | undefined> = { PATH: "/bin", HOME: "/h" },
) {
  const calls: Call[] = [];
  const d: ScanDeps = {
    run: (cmd, opts) => {
      calls.push({ cmd, opts });
      const next = results.shift();
      if (!next) throw new Error("unexpected command");
      if (next instanceof Error) throw next;
      return next;
    },
    exists: (rel) => present.includes(rel),
    hasSource: () => true,
    env,
  };
  return { d, calls };
}

const failed = {
  status: "failed" as const,
  skippedRules: ["dead_exports", "unreferenced_files"],
};

describe("parseKnipReport", () => {
  it("maps recorded output to sorted candidates, without test or index files", () => {
    expect(parseKnipReport(JSON.stringify(okOutput))).toEqual([
      {
        rule_id: "dead_exports",
        file: "src/math.ts",
        symbol: "UnusedShape",
        line: 3,
      },
      {
        rule_id: "dead_exports",
        file: "src/math.ts",
        symbol: "unusedValue",
        line: 2,
      },
      {
        rule_id: "unreferenced_files",
        file: "src/orphan.ts",
        symbol: "orphan.ts",
      },
    ]);
  });

  it("reads namespace export types, ignores absent arrays and dedupes", () => {
    const report = {
      issues: [
        { file: "a.ts", nsExports: [{ name: "x", line: 1 }] },
        { file: "a.ts", nsTypes: [{ name: "T" }], exports: [] },
        { file: "a.ts", nsExports: [{ name: "x", line: 1 }] },
        { file: "package.json", dependencies: [{ name: "left-pad" }] },
      ],
    };
    expect(parseKnipReport(JSON.stringify(report))).toEqual([
      { rule_id: "dead_exports", file: "a.ts", symbol: "T" },
      { rule_id: "dead_exports", file: "a.ts", symbol: "x", line: 1 },
    ]);
  });

  it.each([
    ["not JSON", "bunx: network error"],
    ["empty", ""],
    ["no issues list", "{}"],
    ["an issue without a file", '{"issues":[{}]}'],
    ["a non-array type", '{"issues":[{"file":"a.ts","exports":{}}]}'],
    ["a nameless entry", '{"issues":[{"file":"a.ts","exports":[{}]}]}'],
  ])("throws on %s", (_label, stdout) => {
    expect(() => parseKnipReport(stdout)).toThrow();
  });
});

describe("scanRepo", () => {
  it("runs the pinned knip in the repo and accepts exit 1", () => {
    const { d, calls } = deps([OK]);
    const result = scanRepo("/repo", d);
    expect(result).toMatchObject({ status: "ok", version: KNIP_VERSION });
    expect(result.status === "ok" && result.candidates).toHaveLength(3);
    expect(KNIP_VERSION).toBe("6.59.0");
    expect(calls.map((c) => c.cmd)).toEqual([
      ["bunx", "knip@6.59.0", "--reporter", "json"],
    ]);
    expect(calls[0]?.opts).toMatchObject({
      cwd: "/repo",
      timeoutMs: 300_000,
    });
  });

  it("accepts exit 0 with no issues", () => {
    const { d } = deps([{ exitCode: 0, stdout: '{"issues":[]}', stderr: "" }]);
    expect(scanRepo("/repo", d)).toMatchObject({
      status: "ok",
      candidates: [],
    });
  });

  it("reports a recorded failing run as failed, though it printed JSON", () => {
    const { d } = deps([failedRun]);
    const result = scanRepo("/repo", d);
    expect(result).toMatchObject(failed);
    expect(result.status === "failed" && result.error).toContain(
      "Cannot find module 'missing-test-runner'",
    );
  });

  it.each([
    ["unparseable output", { exitCode: 0, stdout: "oops", stderr: "" }],
    ["a timeout or spawn error", new Error("spawnSync bunx ETIMEDOUT")],
  ])("reports %s as failed", (_label, outcome) => {
    const { d } = deps([outcome]);
    expect(scanRepo("/repo", d)).toMatchObject(failed);
  });

  it("is not applicable without a root package.json or JS/TS source", () => {
    const noPkg = deps([], []);
    expect(scanRepo("/repo", noPkg.d).status).toBe("not_applicable");
    const noSource = deps([]);
    noSource.d.hasSource = () => false;
    expect(scanRepo("/repo", noSource.d).status).toBe("not_applicable");
    expect([...noPkg.calls, ...noSource.calls]).toEqual([]);
  });

  it("passes only PATH, HOME, TMPDIR and LANG to install and knip", () => {
    const { d, calls } = deps(
      [{ exitCode: 0, stdout: "", stderr: "" }, OK],
      ["package.json", "bun.lock"],
      {
        PATH: "/bin",
        HOME: "/h",
        TMPDIR: "/t",
        LANG: "C",
        GH_TOKEN: "made-up",
        SHIPWRIGHT_TASK_STORE_TOKEN: "made-up",
      },
    );
    scanRepo("/repo", d);
    expect(calls).toHaveLength(2);
    for (const c of calls)
      expect(c.opts.env).toEqual({
        PATH: "/bin",
        HOME: "/h",
        TMPDIR: "/t",
        LANG: "C",
      });
  });

  it.each([
    ["bun.lock", "bun install --frozen-lockfile --ignore-scripts"],
    ["bun.lockb", "bun install --frozen-lockfile --ignore-scripts"],
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile --ignore-scripts"],
    ["yarn.lock", "yarn install --frozen-lockfile --ignore-scripts"],
    ["package-lock.json", "npm ci --ignore-scripts"],
    ["npm-shrinkwrap.json", "npm ci --ignore-scripts"],
  ])("installs from %s when node_modules is missing", (lock, command) => {
    const { d, calls } = deps(
      [{ exitCode: 0, stdout: "", stderr: "" }, OK],
      ["package.json", lock],
    );
    expect(scanRepo("/repo", d).status).toBe("ok");
    expect(calls[0]?.cmd.join(" ")).toBe(command);
  });

  it("does not install without a lockfile", () => {
    const { d, calls } = deps([OK], ["package.json"]);
    scanRepo("/repo", d);
    expect(calls.map((c) => c.cmd[0])).toEqual(["bunx"]);
  });

  it.each([
    ["exits non-zero", { exitCode: 1, stdout: "", stderr: "lockfile frozen" }],
    ["cannot be spawned", new Error("spawnSync pnpm ENOENT")],
  ])("fails without running knip when the install %s", (_label, outcome) => {
    const { d, calls } = deps([outcome], ["package.json", "pnpm-lock.yaml"]);
    const result = scanRepo("/repo", d);
    expect(result).toMatchObject(failed);
    expect(result.status === "failed" && result.error).toContain(
      "pnpm install",
    );
    expect(calls).toHaveLength(1);
  });
});
