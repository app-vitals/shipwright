import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { FIXED_TEXT } from "./check-review-disclosure.ts";
import { validatePrePost } from "./check-review-prepost.ts";
import {
  readScanResult,
  saveScanResult,
  scanResultPath,
} from "./scan-result.ts";

/**
 * Runs the check-review-disclosure.ts CLI against fixture clones under
 * <root>/repos. A stub `gh` that always exits non-zero is put first on PATH,
 * so the CLI never reaches GitHub and every visibility lookup fails. That is
 * the fail-safe path: the PR repo counts as public, every other clone as
 * private.
 */
const SCRIPT = join(import.meta.dir, "check-review-disclosure.ts");
const PR = "acme/widgets";
const REVIEWER = "shipwright:code-reviewer";
const REVIEWER2 = "other:vaultrepo-checker";
const ROSTER = `Reviewers:\n- ${REVIEWER} (sonnet, 1 finding)\n- ${REVIEWER2} (sonnet, no findings)`;

let root: string;
let stubBin: string;

/** Writes an executable `gh` that fails, so lookups never touch the network. */
function stubGh() {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const gh = join(bin, "gh");
  writeFileSync(gh, "#!/bin/sh\necho 'stub gh: offline' >&2\nexit 1\n");
  chmodSync(gh, 0o755);
  return bin;
}

function clone(name: string, files: Record<string, string>) {
  const dir = join(root, "repos", name);
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) =>
    Bun.spawnSync(["git", "-C", dir, ...a], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
  g("init", "-q");
  g("remote", "add", "origin", `https://github.com/acme/${name}.git`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  return dir;
}

function run(input: object, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bun", "run", SCRIPT, JSON.stringify(input)], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}`,
      HOME: root,
      ...env,
    },
  });
  return {
    exitCode: r.exitCode,
    out: JSON.parse(r.stdout.toString().trim()),
  };
}

const input = (body: string, extra: object = {}) => ({
  repo: PR,
  workspaceRoot: root,
  mode: "enforce",
  review: {
    commit_id: "abc",
    event: "COMMENT",
    body,
    comments: [
      { path: "src/a.ts", line: 4, side: "RIGHT", body: "Nit: rename." },
    ],
  },
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disclosure-cli-"));
  stubBin = stubGh();
  clone("widgets", { "src/a.ts": "export const a = 1;\n" });
  clone("vaultrepo", {
    "internal/ledger.ts":
      "export function settleLedgerEntries(batchId: string) { return batchId; }\n",
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("check-review-disclosure CLI", () => {
  it("rewrites a leak of a private clone not named in any config, exit 0, roster intact", () => {
    const body = `Verdict: COMMENT — one issue\nThis drifts from internal/ledger.ts.\n${ROSTER}`;
    const { exitCode, out } = run(input(body));
    expect(exitCode).toBe(0);
    expect(out.status).toBe("rewritten");
    expect(out.review.body).toBe(
      `Verdict: COMMENT — one issue\n${FIXED_TEXT}\n${ROSTER}`,
    );
    expect(out.rewritten[0].original).toBe(
      "This drifts from internal/ledger.ts.",
    );
    expect(
      validatePrePost({
        reviewers: [REVIEWER, REVIEWER2],
        body: out.review.body,
      }).valid,
    ).toBe(true);
  });

  it("leaves a clean review identical, and a large fixture clone finishes in time", () => {
    const filler = Array.from(
      { length: 2000 },
      (_, i) => `export const value${i} = computeSomething(${i}, "filler");`,
    ).join("\n");
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) files[`pkg${i}/mod.ts`] = filler;
    clone("bigrepo", files);
    const body = `Verdict: COMMENT — fine\nMinor wording issue in the docs section.\n${ROSTER}`;
    const t = Date.now();
    const { exitCode, out } = run(input(body));
    expect(Date.now() - t).toBeLessThan(30_000);
    expect(exitCode).toBe(0);
    expect(out.status).toBe("unchanged");
    expect(out.review.body).toBe(body);
  }, 60_000);

  it("a timeout twice gives fixed text for every finding and exit 0", () => {
    const body = `Verdict: COMMENT — s\nMinor wording issue here that is long enough to scan.\n${ROSTER}`;
    // A 0 ms limit has always run out by the first search step, so both
    // attempts time out. 1 ms was racy: a fast grep could finish inside it.
    const { exitCode, out } = run(input(body, { timeoutMs: 0 }));
    expect(exitCode).toBe(0);
    expect(out.status).toBe("fallback");
    expect(out.reason).toBe("timeout");
    expect(out.review.body).toBe(
      `Verdict: COMMENT\n1 finding replaced.\n${FIXED_TEXT}\n${ROSTER}`,
    );
    expect(out.review.comments[0]).toMatchObject({
      path: "src/a.ts",
      line: 4,
      body: FIXED_TEXT,
    });
  });

  it("report-private: a timeout holds the findings with no placeholder and records the reason", () => {
    const body = `Verdict: COMMENT — s\nMinor wording issue here that is long enough to scan.\n${ROSTER}`;
    const { exitCode, out } = run({
      ...input(body, { timeoutMs: 0 }),
      mode: "report-private",
    });
    expect(exitCode).toBe(0);
    expect(out.status).toBe("held");
    expect(out.reason).toBe("timeout");
    expect(out.held).toEqual([
      { path: "src/a.ts", line: 4 },
      { path: null, line: null },
    ]);
    expect(out.review.comments).toEqual([]);
    expect(out.review.body).toBe(
      `Verdict: COMMENT\n2 findings held for review.\n${ROSTER}`,
    );
    expect(JSON.stringify(out.review)).not.toContain(FIXED_TEXT);
  });

  it("never reads ignored files: a large ignored dependency folder is skipped and its content is not a hit", () => {
    const dir = clone("depsrepo", {
      ".gitignore": "node_modules/\n",
      "src/x.ts": "export const x = 1;\n",
    });
    const secret =
      "export function ignoredOnlyHelperFunction(argument: string) { return argument; }";
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), `${secret}\n`);
    const filler = "x".repeat(1_000_000);
    for (let i = 0; i < 20; i++)
      writeFileSync(join(dir, "node_modules", "pkg", `big${i}.js`), filler);
    const longText = Array.from(
      { length: 200 },
      (_, i) =>
        `Finding ${i}: this paragraph discusses wording at length number ${i}.`,
    ).join("\n");
    const body = `Verdict: COMMENT — s\n${secret}\n${longText}\n${ROSTER}`;
    const t = Date.now();
    const { exitCode, out } = run(input(body));
    expect(Date.now() - t).toBeLessThan(15_000);
    expect(exitCode).toBe(0);
    expect(out.status).toBe("unchanged");
    expect(out.reason).toBe("none");
    expect(typeof out.durationMs).toBe("number");
  }, 60_000);

  it("prints the proof line on stderr and skips in mode report", () => {
    const r = Bun.spawnSync(
      [
        "bun",
        "run",
        SCRIPT,
        JSON.stringify(input("Verdict: COMMENT", { mode: "report" })),
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env } },
    );
    const out = JSON.parse(r.stdout.toString().trim());
    expect(out.status).toBe("skipped");
    expect(out.reason).toBe("mode");
    expect(r.stderr.toString()).toContain(
      "10.4 private-detail check: skipped (mode)",
    );
  });

  it("with mode omitted, reads SHIPWRIGHT_REVIEW_SIBLINGS from the real environment", () => {
    const body = `Verdict: COMMENT — one issue\nThis drifts from internal/ledger.ts.\n${ROSTER}`;
    const { mode: _omitted, ...noMode } = input(body);
    expect("mode" in noMode).toBe(false);

    const enforce = run(noMode, { SHIPWRIGHT_REVIEW_SIBLINGS: "enforce" });
    expect(enforce.exitCode).toBe(0);
    expect(enforce.out.status).toBe("rewritten");
    expect(enforce.out.reason).toBe("hit");

    const report = run(noMode, { SHIPWRIGHT_REVIEW_SIBLINGS: "report" });
    expect(report.exitCode).toBe(0);
    expect(report.out.status).toBe("skipped");
    expect(report.out.reason).toBe("mode");
  });

  it("reports reason hit on a rewrite", () => {
    const body = `Verdict: COMMENT — one issue\nThis drifts from internal/ledger.ts.\n${ROSTER}`;
    expect(run(input(body)).out.reason).toBe("hit");
  });

  it("a clone that is not a git repository gives fallback with reason error", () => {
    // Only .git/config, so the clone is discovered but `git grep` cannot run there.
    const dir = join(root, "repos", "plaindir");
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(
      join(dir, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/plaindir.git\n`,
    );
    const copied =
      "export function reconcileHiddenBalances(accountRef: string) { return accountRef; }";
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "hidden.ts"), `${copied}\n`);
    const body = `Verdict: COMMENT — s\n${copied}\n${ROSTER}`;
    const { exitCode, out } = run(input(body), {
      GIT_CEILING_DIRECTORIES: join(root, "repos"),
    });
    expect(exitCode).toBe(0);
    expect(out.status).toBe("fallback");
    expect(out.reason).toBe("error");
  });

  it("exits 0 on unusable input", () => {
    const r = Bun.spawnSync(["bun", "run", SCRIPT, "not json"], {
      stdout: "pipe",
    });
    expect(r.exitCode).toBe(0);
  });
});

describe("check-review-disclosure CLI saved scan result", () => {
  const ID = { repo: PR, prNumber: 12, commitSha: "abc" };
  const saved = () => scanResultPath(root, ID) as string;
  const LEAK = `Verdict: COMMENT — one issue\nThis drifts from internal/ledger.ts.\n${ROSTER}`;

  it("saves status, reason and duration for the PR head, never the originals", () => {
    const { out } = run(input(LEAK, { prNumber: ID.prNumber }));
    expect(out.status).toBe("rewritten");
    const text = readFileSync(saved(), "utf8");
    expect(JSON.parse(text)).toEqual({
      ...ID,
      status: "rewritten",
      reason: "hit",
      durationMs: out.durationMs,
    });
    expect(text).not.toContain("ledger");
  });

  it("saves a skipped result", () => {
    run(input("Verdict: APPROVE", { prNumber: ID.prNumber, mode: "report" }));
    expect(readScanResult(root, ID)).toMatchObject({
      kind: "found",
      scan: { status: "skipped", reason: "mode" },
    });
  });

  it.each([
    ["no PR number", {}],
    ["a non-number PR number", { prNumber: "12" }],
  ])("saves nothing with %s", (_name, extra) => {
    expect(run(input(LEAK, extra)).out.status).toBe("rewritten");
    expect(existsSync(join(root, ".shipwright"))).toBe(false);
  });

  it("a failed save changes neither the exit code nor the output", () => {
    writeFileSync(join(root, ".shipwright"), "a file, not a directory");
    const { exitCode, out } = run(input(LEAK, { prNumber: ID.prNumber }));
    expect(exitCode).toBe(0);
    expect(out.status).toBe("rewritten");
  });

  it("a run killed mid-scan leaves no earlier result of this head behind", () => {
    saveScanResult(root, ID, { status: "unchanged" });
    writeFileSync(join(stubBin, "gh"), "#!/bin/sh\nexec sleep 10\n");
    Bun.spawnSync(
      [
        "bun",
        "run",
        SCRIPT,
        JSON.stringify(input(LEAK, { prNumber: ID.prNumber })),
      ],
      {
        timeout: 3000,
        env: {
          ...process.env,
          HOME: root,
          PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}`,
        },
      },
    );
    expect(existsSync(saved())).toBe(false);
  }, 30_000);
});
