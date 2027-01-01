import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveScanResult, scanResultPath } from "./scan-result";
import {
  assemblePayload,
  type FetchFn,
  mergeStamp,
  parseCliArgs,
  stampFields,
  USAGE,
  type WriteInput,
  writeReviewPass,
} from "./write-review-pass";

const CR = "shipwright:code-reviewer";
const input = (over: Partial<WriteInput> = {}): WriteInput => ({
  commitSha: "abc123",
  verdict: "COMMENT",
  reviewers: [CR],
  fallbackModel: "sonnet",
  verifierRan: false,
  findings: [
    { title: "t", file: "a.ts", line: 3, sources: [CR], posted: true },
  ],
  postedComments: [{ id: 9, path: "a.ts", line: 3 }],
  ...over,
});

function pluginRoot(version?: string): string {
  const root = mkdtempSync(join(tmpdir(), "wrp-"));
  mkdirSync(join(root, ".claude-plugin"));
  writeFileSync(
    join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify(version ? { version } : {}),
  );
  return root;
}

const ENV = {
  SHIPWRIGHT_TASK_STORE_URL: "http://store.test/",
  SHIPWRIGHT_TASK_STORE_TOKEN: "tok",
  PR_RECORD_ID: "pr-1",
  ANTHROPIC_MODEL: "claude-x",
};

function recorder(status = 201) {
  const calls: Array<{ url: string; init: Parameters<FetchFn>[1] }> = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300 };
  };
  return { calls, fetchFn };
}

describe("parseCliArgs", () => {
  it.each([
    [["--help"]],
    [["-h"]],
    [['{"a":1}', "--help"]],
    [["--pr-record-id", "rec-1", "-h"]],
    [["--bogus", "--help"]],
  ])("%j asks for help", (args) => {
    expect(parseCliArgs(args)).toEqual({ kind: "help" });
  });

  it.each([
    [["--bogus"], "--bogus"],
    [['{"a":1}', "--dry-run"], "--dry-run"],
    [["--pr-record-id=rec-1"], "--pr-record-id=rec-1"],
    [["--first", "--second"], "--first"],
  ])("%j reports the unknown flag", (args, flag) => {
    expect(parseCliArgs(args)).toEqual({ kind: "unknown-flag", flag });
  });

  it("takes the record id and the JSON arg in either order", () => {
    const expected = {
      kind: "write" as const,
      prRecordId: "rec-1",
      inputArg: '{"a":1}',
    };
    expect(parseCliArgs(["--pr-record-id", "rec-1", '{"a":1}'])).toEqual(
      expected,
    );
    expect(parseCliArgs(['{"a":1}', "--pr-record-id", "rec-1"])).toEqual(
      expected,
    );
  });

  it("leaves both unset when no args are given (stdin input)", () => {
    expect(parseCliArgs([])).toEqual({
      kind: "write",
      prRecordId: undefined,
      inputArg: undefined,
    });
  });
});

describe("USAGE", () => {
  it("is one line naming the flag and every input field", () => {
    expect(USAGE).not.toContain("\n");
    expect(USAGE).toContain("--pr-record-id");
    for (const field of [
      "commitSha",
      "reviewCycle",
      "verdict",
      "reviewers",
      "fallbackModel",
      "verifierRan",
      "findings",
      "postedComments",
      "rewritten",
      "staged",
      "linkedTask",
      "siblingsOpened",
      "siblingMode",
      "scan",
      "prRecordId",
    ]) {
      expect(USAGE).toMatch(new RegExp(`\\b${field}\\b`));
    }
  });
});

describe("assemblePayload", () => {
  it("builds the pass payload with sibling mode and scan fields", () => {
    const p = assemblePayload(
      input({
        siblingMode: "available",
        scan: { status: "clean", reason: "none", durationMs: 120 },
      }),
    );
    expect(p.commitSha).toBe("abc123");
    expect(p.siblingMode).toBe("available");
    expect(p.privateScanStatus).toBe("clean");
    expect(p.privateScanReason).toBe("none");
    expect(p.privateScanDurationMs).toBe(120);
    expect(p.findings[0]?.commentId).toBe("9");
  });

  it("omits sibling mode when absent", () => {
    const p = assemblePayload(input());
    expect("siblingMode" in p).toBe(false);
  });

  it("throws on missing arrays", () => {
    expect(() => assemblePayload({ verdict: "COMMENT" } as never)).toThrow(
      'needs "reviewers" and "findings"',
    );
  });
});

describe("stamp merge", () => {
  it("reads version from the manifest and model from env, omitting nulls", () => {
    const root = pluginRoot("4.5.6");
    try {
      expect(stampFields({ ANTHROPIC_MODEL: "m1" }, root)).toEqual({
        pluginVersion: "4.5.6",
        stampModel: "m1",
      });
      expect(stampFields({}, root)).toEqual({ pluginVersion: "4.5.6" });
      expect(stampFields({ ANTHROPIC_MODEL: "m" }, pluginRoot())).toEqual({
        stampModel: "m",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("merges onto the payload without touching outcomes", () => {
    const p = assemblePayload(input());
    const m = mergeStamp(p, { pluginVersion: "1.0.0", stampModel: "m" });
    expect(m.pluginVersion).toBe("1.0.0");
    expect(m.stampModel).toBe("m");
    expect(m.outcomes).toEqual(p.outcomes);
  });
});

describe("writeReviewPass", () => {
  it("posts the stamped payload with auth and prints one success line", async () => {
    const root = pluginRoot("2.0.0");
    const { calls, fetchFn } = recorder(201);
    const r = await writeReviewPass({
      input: input({ siblingMode: "enforce", scan: { status: "unchanged" } }),
      env: ENV,
      fetchFn,
      pluginRoot: root,
    });
    rmSync(root, { recursive: true, force: true });
    expect(r.ok).toBe(true);
    expect(r.line).toBe("Review pass recorded for PR record pr-1 (HTTP 201)");
    expect(r.line).not.toContain("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://store.test/prs/pr-1/review-passes");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]?.init.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(calls[0]?.init.body as string);
    expect(body.pluginVersion).toBe("2.0.0");
    expect(body.stampModel).toBe("claude-x");
    expect(body.siblingMode).toBe("enforce");
  });

  it("an arg or input prRecordId wins over env", async () => {
    const { calls, fetchFn } = recorder(200);
    const over = { prRecordId: "from-input", scan: { status: "unchanged" } };
    await writeReviewPass({
      input: input(over),
      env: ENV,
      fetchFn,
    });
    await writeReviewPass({
      input: input(over),
      prRecordId: "from-arg",
      env: ENV,
      fetchFn,
    });
    expect(calls[0]?.url).toContain("/prs/from-input/");
    expect(calls[1]?.url).toContain("/prs/from-arg/");
  });

  it("a build failure warns with the exact reason and skips the POST", async () => {
    const { calls, fetchFn } = recorder();
    const r = await writeReviewPass({
      input: { verdict: "COMMENT" } as never,
      env: ENV,
      fetchFn,
    });
    expect(r.ok).toBe(false);
    expect(r.line).toBe(
      'Warning: review pass write failed — continuing (non-fatal): payload build failed: Input JSON needs "reviewers" and "findings" arrays',
    );
    expect(calls).toHaveLength(0);
  });

  it("a missing PR record id warns and skips the POST", async () => {
    const { calls, fetchFn } = recorder();
    const r = await writeReviewPass({
      input: input(),
      env: { ...ENV, PR_RECORD_ID: " " },
      fetchFn,
    });
    expect(r.line).toBe(
      "Warning: review pass write failed — continuing (non-fatal): PR_RECORD_ID is missing",
    );
    expect(calls).toHaveLength(0);
  });

  it("missing store url or token warns", async () => {
    const { fetchFn } = recorder();
    const a = await writeReviewPass({
      input: input(),
      env: { ...ENV, SHIPWRIGHT_TASK_STORE_URL: undefined },
      fetchFn,
    });
    const b = await writeReviewPass({
      input: input(),
      env: { ...ENV, SHIPWRIGHT_TASK_STORE_TOKEN: undefined },
      fetchFn,
    });
    expect(a.line).toContain("SHIPWRIGHT_TASK_STORE_URL is not set");
    expect(b.line).toContain("SHIPWRIGHT_TASK_STORE_TOKEN is not set");
  });

  it.each([400, 404, 500, 503])(
    "non-2xx %i warns with the code",
    async (code) => {
      const { fetchFn } = recorder(code);
      const r = await writeReviewPass({ input: input(), env: ENV, fetchFn });
      expect(r.ok).toBe(false);
      expect(r.line).toBe(
        `Warning: review pass write failed — continuing (non-fatal): POST /prs/pr-1/review-passes returned HTTP ${code}`,
      );
    },
  );

  it("a network error warns with its message", async () => {
    const r = await writeReviewPass({
      input: input(),
      env: ENV,
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(r.line).toContain("request failed: ECONNREFUSED");
    expect(r.line.startsWith("Warning: review pass write failed")).toBe(true);
  });
});

describe("writeReviewPass scan status", () => {
  const REPO = "org/repo";
  const ID = { repo: REPO, prNumber: 7, commitSha: "abc123" };
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wrp-scan-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  type Opts = {
    over?: Partial<WriteInput>;
    record?: () => Promise<{ status: number; body?: unknown }>;
    visibility?: () => Promise<string | null | undefined>;
    env?: Record<string, string | undefined>;
  };

  async function write(opts: Opts = {}) {
    const gets: string[] = [];
    const lookups: string[] = [];
    let posted: Record<string, unknown> = {};
    const record =
      opts.record ??
      (async () => ({ status: 200, body: { repo: REPO, prNumber: 7 } }));
    const fetchFn: FetchFn = async (url, init) => {
      if (init.method === "GET") {
        gets.push(url);
        const r = await record();
        return {
          status: r.status,
          ok: r.status < 300,
          json: async () => r.body,
        };
      }
      posted = JSON.parse(init.body as string);
      return { status: 201, ok: true };
    };
    const r = await writeReviewPass({
      input: input(opts.over),
      env: { ...ENV, HOME: root, ...opts.env },
      fetchFn,
      lookup: {
        repoVisibility: async (repo) => {
          lookups.push(repo);
          return (opts.visibility ?? (async () => "PUBLIC"))();
        },
      },
    });
    const scan = [
      posted.privateScanStatus,
      posted.privateScanReason,
      posted.privateScanDurationMs,
    ];
    return { r, scan, gets, lookups };
  }

  const NOT_RECORDED = ["not_recorded", undefined, undefined];
  const SAVED = { status: "unchanged", reason: "none", durationMs: 12 };

  it("the passed scan wins, with no record or visibility lookup", async () => {
    saveScanResult(root, ID, SAVED);
    const { scan, gets, lookups } = await write({
      over: { scan: { status: "held", reason: "hit", durationMs: 5 } },
    });
    expect(scan).toEqual(["held", "hit", 5]);
    expect(gets).toEqual([]);
    expect(lookups).toEqual([]);
  });

  it.each([[null], [{}], [{ status: "" }], [{ status: null }]])(
    "a scan with no status (%j) counts as not passed",
    async (passed) => {
      saveScanResult(root, ID, SAVED);
      const { scan } = await write({ over: { scan: passed } });
      expect(scan).toEqual(["unchanged", "none", 12]);
    },
  );

  it("else uses the result saved for the record's repo, PR and this commit", async () => {
    saveScanResult(root, ID, SAVED);
    const { scan, gets, lookups } = await write();
    expect(scan).toEqual(["unchanged", "none", 12]);
    expect(gets).toEqual(["http://store.test/prs/pr-1"]);
    expect(lookups).toEqual([]);
  });

  it.each([
    ["another commit", { ...ID, commitSha: "def456" }],
    ["another PR", { ...ID, prNumber: 8 }],
    ["another repo", { ...ID, repo: "org/other" }],
  ])("never uses a result saved for %s", async (_name, other) => {
    saveScanResult(root, other, SAVED);
    expect((await write()).scan).toEqual(NOT_RECORDED);
  });

  it("uses no saved result when the pass has no commit", async () => {
    saveScanResult(root, ID, SAVED);
    const { scan } = await write({
      over: { commitSha: undefined, reviewCycle: 1 },
    });
    expect(scan).toEqual(NOT_RECORDED);
  });

  it.each(["PRIVATE", "INTERNAL"])(
    "else records skipped / not_public for a %s PR repo",
    async (visibility) => {
      const { scan, lookups } = await write({
        visibility: async () => visibility,
      });
      expect(scan).toEqual(["skipped", "not_public", undefined]);
      expect(lookups).toEqual([REPO]);
    },
  );

  it("else records not_recorded for a public PR repo", async () => {
    const { scan } = await write();
    expect(scan).toEqual(NOT_RECORDED);
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("gh down"))],
    ["returns nothing", async () => undefined],
  ])(
    "a visibility lookup that %s gives not_recorded",
    async (_name, visibility) => {
      const { r, scan } = await write({ visibility });
      expect(r.ok).toBe(true);
      expect(scan).toEqual(NOT_RECORDED);
    },
  );

  it.each([
    ["throws", async () => Promise.reject(new Error("ECONNRESET"))],
    ["is a 404", async () => ({ status: 404 })],
    ["has no repo", async () => ({ status: 200, body: { prNumber: 7 } })],
    ["is not an object", async () => ({ status: 200, body: null })],
  ])(
    "a record lookup that %s gives not_recorded and still writes",
    async (_name, record) => {
      saveScanResult(root, ID, SAVED);
      const { r, scan } = await write({ record });
      expect(r.ok).toBe(true);
      expect(scan).toEqual(NOT_RECORDED);
    },
  );

  it("an unreadable saved result gives not_recorded, even on a private repo", async () => {
    const path = scanResultPath(root, ID) as string;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{nope");
    const { r, scan } = await write({ visibility: async () => "PRIVATE" });
    expect(r.ok).toBe(true);
    expect(scan).toEqual(NOT_RECORDED);
  });

  it("finds the saved result with no WORKSPACE_ROOT in the environment", async () => {
    saveScanResult(root, ID, SAVED);
    const { scan } = await write({ env: { WORKSPACE_ROOT: undefined } });
    expect(scan).toEqual([SAVED.status, SAVED.reason, SAVED.durationMs]);
  });
});
