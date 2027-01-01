/**
 * write-review-pass.ts against a real task-store app (real Postgres): the CLI's
 * request is served by createTaskStoreApp over a local Bun.serve.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { SYSTEM_PRINCIPAL } from "../../../task-store/src/access-policy.ts";
import { createTaskStoreApp } from "../../../task-store/src/app.ts";
import { DEFAULT_ACCOUNT_ID } from "../../../task-store/src/default-account.ts";
import {
  createPrismaClient,
  type PrismaClient,
} from "../../../task-store/src/prisma-client.ts";
import { PullRequestService } from "../../../task-store/src/pull-request-service.ts";
import { ReviewPassService } from "../../../task-store/src/review-pass-service.ts";
import { SessionService } from "../../../task-store/src/session-service.ts";
import { TaskService } from "../../../task-store/src/task-service.ts";
import { TaskTokenService } from "../../../task-store/src/token-service.ts";
import { saveScanResult } from "./scan-result";
import { readPluginVersion } from "./stamp";
import { USAGE, writeReviewPass } from "./write-review-pass";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const CR = "shipwright:code-reviewer";
const SCRIPT = join(import.meta.dir, "write-review-pass.ts");

/** process.env without the store and record vars, so the CLI sees only what a test passes. */
function cleanEnv(): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "PR_RECORD_ID" || k.startsWith("SHIPWRIGHT_TASK_STORE_"))
      continue;
    e[k] = v;
  }
  return e;
}

/** Runs the CLI with `stdin` piped in; returns exit code and stdout lines. */
function runCli(
  args: string[],
  stdin: string,
  env: Record<string, string> = {},
) {
  const r = Bun.spawnSync(["bun", "run", SCRIPT, ...args], {
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...cleanEnv(), ...env },
  });
  return {
    exitCode: r.exitCode,
    lines: r.stdout
      .toString()
      .split("\n")
      .filter((l) => l.length > 0),
  };
}

const WARN =
  "Warning: review pass write failed \u2014 continuing (non-fatal): ";
const MIN_INPUT = {
  commitSha: "sha-1",
  verdict: "COMMENT",
  reviewers: [CR],
  verifierRan: false,
  findings: [],
  postedComments: [],
};

describe("write-review-pass CLI (subprocess)", () => {
  it("invalid JSON on stdin: exit 0, one warning line", () => {
    const { exitCode, lines } = runCli([], "not json");
    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    expect(
      lines[0]?.startsWith(`${WARN}payload build failed: Invalid input`),
    ).toBe(true);
  });

  it("--pr-record-id with the store URL unset: exit 0, one warning line", () => {
    const { exitCode, lines } = runCli(
      ["--pr-record-id", "rec-1"],
      JSON.stringify(MIN_INPUT),
      { SHIPWRIGHT_TASK_STORE_TOKEN: "t" },
    );
    expect(exitCode).toBe(0);
    expect(lines).toEqual([`${WARN}SHIPWRIGHT_TASK_STORE_URL is not set`]);
  });

  // A store URL and token are set and the input is valid, so a write attempt
  // would print its own line instead of the expected one.
  const WRITABLE = {
    SHIPWRIGHT_TASK_STORE_URL: "http://127.0.0.1:1",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    PR_RECORD_ID: "rec-1",
  };

  it.each(["--help", "-h"])("%s: exit 0, one usage line, no write", (flag) => {
    const { exitCode, lines } = runCli(
      [flag, JSON.stringify(MIN_INPUT)],
      "",
      WRITABLE,
    );
    expect(exitCode).toBe(0);
    expect(lines).toEqual([USAGE]);
  });

  it("an unknown flag: exit 0, one warning line naming it, no write", () => {
    const { exitCode, lines } = runCli(
      ["--bogus", JSON.stringify(MIN_INPUT)],
      "",
      WRITABLE,
    );
    expect(exitCode).toBe(0);
    expect(lines).toEqual([`${WARN}unknown flag --bogus`]);
  });

  it("no record id from argv, input or env: exit 0, missing-id warning", () => {
    const { exitCode, lines } = runCli([JSON.stringify(MIN_INPUT)], "");
    expect(exitCode).toBe(0);
    expect(lines).toEqual([`${WARN}PR_RECORD_ID is missing`]);
  });
});

describe("scan status, check CLI to writer CLI (subprocess, fake store)", () => {
  const CHECK = join(import.meta.dir, "check-review-disclosure.ts");
  let root: string;
  let server: ReturnType<typeof Bun.serve>;
  let posted: Record<string, unknown>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wrp-chain-"));
    posted = {};
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (req.method === "GET")
          return Response.json({ repo: "org/r", prNumber: 7 });
        posted = (await req.json()) as Record<string, unknown>;
        return Response.json({}, { status: 201 });
      },
    });
  });
  afterEach(() => {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  /** Environment with a stub `gh` first on PATH that runs `body`. */
  function env(gh: string): Record<string, string> {
    writeFileSync(join(root, "gh"), `#!/bin/sh\n${gh}\n`);
    chmodSync(join(root, "gh"), 0o755);
    return {
      ...cleanEnv(),
      PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      WORKSPACE_ROOT: root,
      SHIPWRIGHT_TASK_STORE_URL: `http://localhost:${server.port}`,
      SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      PR_RECORD_ID: "rec-1",
    };
  }

  // Async spawn: the fake store is served by this process.
  async function run(script: string, input: object, e: Record<string, string>) {
    const proc = Bun.spawn(["bun", "run", script, JSON.stringify(input)], {
      stdout: "pipe",
      stderr: "pipe",
      env: e,
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return out.trim();
  }

  const status = () => [posted.privateScanStatus, posted.privateScanReason];

  it("stores the result the check saved for this head", async () => {
    const e = env("exit 1");
    await run(
      CHECK,
      {
        repo: "org/r",
        prNumber: 7,
        workspaceRoot: root,
        mode: "report",
        review: { commit_id: "sha-1", body: "Verdict: APPROVE" },
      },
      e,
    );
    await run(SCRIPT, MIN_INPUT, e);
    expect(status()).toEqual(["skipped", "mode"]);
  });

  it("with no saved result, records not_public for a private repo", async () => {
    await run(SCRIPT, MIN_INPUT, env("echo PRIVATE"));
    expect(status()).toEqual(["skipped", "not_public"]);
  });

  it("with no saved result and a failing gh, records not_recorded", async () => {
    await run(SCRIPT, MIN_INPUT, env("exit 1"));
    expect(status()).toEqual(["not_recorded", undefined]);
  });
});

describeOrSkip("write-review-pass (integration)", () => {
  let prisma: PrismaClient;
  let prId: string;
  let token: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.reviewFinding.deleteMany();
    await prisma.reviewerOutcome.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskToken.deleteMany();
    token = (
      await new TaskTokenService(prisma).create(SYSTEM_PRINCIPAL, "wrp-admin")
    ).rawToken;
    prId = (
      await prisma.pullRequest.create({
        data: { accountId: DEFAULT_ACCOUNT_ID, repo: "org/r", prNumber: 7 },
      })
    ).id;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService: new TaskTokenService(prisma),
      sessionService: new SessionService(prisma),
      pullRequestService: new PullRequestService(prisma),
      reviewPassService: new ReviewPassService(prisma),
    });
    server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  });
  afterEach(async () => {
    server.stop(true);
    await prisma.$disconnect();
  });

  const env = () => ({
    SHIPWRIGHT_TASK_STORE_URL: `http://localhost:${server.port}`,
    SHIPWRIGHT_TASK_STORE_TOKEN: token,
    PR_RECORD_ID: prId,
    ANTHROPIC_MODEL: "claude-test",
  });
  const input = {
    commitSha: "sha-1",
    verdict: "COMMENT" as const,
    reviewers: [CR],
    verifierRan: false,
    findings: [
      { title: "t", file: "a.ts", line: 3, sources: [CR], posted: true },
    ],
    postedComments: [{ id: 9, path: "a.ts", line: 3 }],
    siblingMode: "available",
    scan: { status: "clean", reason: "none", durationMs: 42 },
  };

  it("stores the stamped pass with sibling mode and scan fields", async () => {
    const r = await writeReviewPass({
      input,
      env: env(),
      fetchFn: (url, init) => fetch(url, init),
    });
    expect(r.ok).toBe(true);
    expect(r.line).toBe(
      `Review pass recorded for PR record ${prId} (HTTP 201)`,
    );
    const rows = await prisma.reviewerOutcome.findMany();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.pluginVersion).toBe(
      readPluginVersion(`${import.meta.dir}/..`) ?? null,
    );
    expect(row?.stampModel).toBe("claude-test");
    expect(row?.siblingMode).toBe("available");
    expect(row?.privateScanStatus).toBe("clean");
    expect(row?.privateScanReason).toBe("none");
    expect(await prisma.reviewFinding.count()).toBe(1);
  });

  it("with no passed scan, reads the PR record and stores the saved result", async () => {
    const root = mkdtempSync(join(tmpdir(), "wrp-db-"));
    saveScanResult(
      root,
      { repo: "org/r", prNumber: 7, commitSha: "sha-1" },
      { status: "unchanged", reason: "none", durationMs: 9 },
    );
    const r = await writeReviewPass({
      input: { ...input, scan: undefined },
      env: { ...env(), WORKSPACE_ROOT: root },
      fetchFn: (url, init) => fetch(url, init),
    });
    rmSync(root, { recursive: true, force: true });
    expect(r.ok).toBe(true);
    const row = await prisma.reviewerOutcome.findFirst();
    expect(row?.privateScanStatus).toBe("unchanged");
    expect(row?.privateScanReason).toBe("none");
    expect(row?.privateScanMs).toBe(9);
  });

  it.each([
    ["PRIVATE", "skipped", "not_public"],
    ["PUBLIC", "not_recorded", null],
  ])(
    "with no scan at all and a %s repo, stores %s",
    async (visibility, status, reason) => {
      const r = await writeReviewPass({
        input: { ...input, scan: undefined },
        env: env(),
        fetchFn: (url, init) => fetch(url, init),
        lookup: { repoVisibility: async () => visibility },
      });
      expect(r.ok).toBe(true);
      const row = await prisma.reviewerOutcome.findFirst();
      expect(row?.privateScanStatus).toBe(status);
      expect(row?.privateScanReason).toBe(reason);
      expect(row?.privateScanMs).toBeNull();
    },
  );

  it("CLI: --pr-record-id with the payload on stdin stores the pass", async () => {
    const proc = Bun.spawn(["bun", "run", SCRIPT, "--pr-record-id", prId], {
      stdin: new TextEncoder().encode(JSON.stringify(input)),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...cleanEnv(), ...env(), PR_RECORD_ID: "" },
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out.trim()).toBe(
      `Review pass recorded for PR record ${prId} (HTTP 201)`,
    );
    expect(await prisma.reviewerOutcome.count()).toBe(1);
  });

  it("a wrong token surfaces the status code as a warning", async () => {
    const r = await writeReviewPass({
      input,
      env: { ...env(), SHIPWRIGHT_TASK_STORE_TOKEN: "nope" },
      fetchFn: (url, init) => fetch(url, init),
    });
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/returned HTTP 40[13]$/);
  });
});
