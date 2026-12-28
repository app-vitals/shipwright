import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("omits sibling mode and scan when absent", () => {
    const p = assemblePayload(input());
    expect("siblingMode" in p).toBe(false);
    expect("privateScanStatus" in p).toBe(false);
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
      input: input({ siblingMode: "enforce" }),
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
    await writeReviewPass({
      input: input({ prRecordId: "from-input" }),
      env: ENV,
      fetchFn,
    });
    await writeReviewPass({
      input: input({ prRecordId: "from-input" }),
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
