/**
 * RDY-3.3: environments-fix routing against the real task store. Plans tasks
 * with the scan's planTasks, bulk-creates them, and checks routing + dedup.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ghSettingsClient } from "./agent-readiness-scorer.ts";
import {
  applyPreviewVerdict,
  type PreviewVerdict,
} from "./environments-preview-verdict.ts";
import {
  dirIO,
  type PlannedTask,
  planTasks,
  runEnvironmentsScan,
} from "./environments-scan.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";
import { FixedClock } from "../../../task-store/src/clock.ts";
import {
  createPrismaClient,
  type PrismaClient,
} from "../../../task-store/src/prisma-client.ts";
import { moveReasonCode } from "../../../task-store/src/routes/reason-code-field.ts";
import { TaskService } from "../../../task-store/src/task-service.ts";
import { TEST_PRINCIPAL } from "../../../task-store/src/test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const NOW = new Date("2026-11-28T12:00:00.000Z");
const REPO = "acme/widgets";
// The task store has no column default for accountId; name the account.
const ACCOUNT_ID = "acc-env-fix";

const WORKFLOW = ".github/workflows/ci.yml";
type Judge = (task: PlannedTask) => Promise<PlannedTask>;

describeOrSkip("environments-fix routing (integration, RDY-3.3)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  let root: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    service = new TaskService(prisma, FixedClock(NOW));
    root = mkdtempSync(join(tmpdir(), "env-fix-"));
    const put = (rel: string, c: string) => {
      const p = join(root, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, c);
    };
    put("package.json", JSON.stringify({ name: "x", scripts: { test: "t" } }));
    put(
      ".github/workflows/ci.yml",
      "jobs:\n  test:\n    steps:\n      - run: npm test\n",
    );
  });

  afterEach(async () => {
    rmSync(root, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  async function queue(judge?: Judge) {
    const active = (
      await service.list(TEST_PRINCIPAL, { repo: REPO, limit: 1000 })
    ).tasks.map((t) => ({ id: t.id, status: t.status }));
    const { findings } = await runEnvironmentsScan({
      repo: REPO,
      io: dirIO(root),
      clock: { now: () => NOW },
      github: ghSettingsClient(() => ({ status: 404, body: null })),
      currentDoc: null,
      activeTasks: active,
    });
    const tasks = planTasks(findings, REPO, active, { now: () => NOW });
    const planned = judge ? await Promise.all(tasks.map(judge)) : tasks;
    if (planned.length) {
      // As POST /tasks/bulk does: `reasonCode` is stored as `blockedReasonCode`.
      const bodies = planned.map((t) => {
        const body: Record<string, unknown> = { ...t };
        moveReasonCode(body);
        return body as unknown as PlannedTask;
      });
      await service.bulk(TEST_PRINCIPAL, bodies, undefined, {
        accountOverride: ACCOUNT_ID,
      });
    }
    return planned;
  }

  it("routes plan / review / auto and does not duplicate on re-run", async () => {
    const first = await queue();
    const stored = (
      await service.list(TEST_PRINCIPAL, { repo: REPO, limit: 1000 })
    ).tasks;
    const get = (check: string) =>
      stored.find((t) => t.id.startsWith(`environments-${check}-widgets-`));

    const preview = get("preview-environment");
    expect(preview?.kind).toBe("prd");
    expect(preview?.hitl).toBe(true);
    expect(preview?.description).toContain("**To pass:**");
    expect(preview?.description).not.toContain("docs/preview-environment.md");

    const errors = get("error-tracking");
    expect(errors?.status).toBe("blocked");
    expect(errors?.blockedReason).toStartWith("needs-review:");
    expect(errors?.blockedReasonCode).toBe("needs_review");

    const lock = get("lockfile");
    expect(lock?.status).toBe("pending");
    expect(lock?.hitl).toBe(false);
    expect(lock?.complexity).toBe(2);
    expect(lock?.model).toBe("haiku");
    expect(lock?.acceptanceCriteria.length).toBeGreaterThan(1);

    expect(stored.length).toBe(first.length);
    expect(await queue()).toEqual([]);
    expect(
      (await service.list(TEST_PRINCIPAL, { repo: REPO, limit: 1000 })).tasks
        .length,
    ).toBe(first.length);
  });

  // The CI here starts the app and tests it with a script the detector does not know.
  const github = {
    getDefaultBranch: async () => "main",
    listCompletedRuns: async () => [
      { id: 1, event: "push", conclusion: "success" },
    ],
    listRunJobs: async () => [{ name: "boot", conclusion: "success" }],
    listMergedPulls: async () => [],
  } as unknown as GitHubActionsClient;

  const judgeWith =
    (verdict: PreviewVerdict): Judge =>
    async (task) =>
      task.id.startsWith("environments-preview-environment-")
        ? applyPreviewVerdict(task, verdict, {
            repo: REPO,
            clock: { now: () => NOW },
            github,
            reader: {
              listFiles: () => dirIO(root).listFiles(),
              read: (p) => dirIO(root).readFile(p) ?? undefined,
            },
          })
        : task;

  const storedPreview = async () =>
    (
      await service.list(TEST_PRINCIPAL, { repo: REPO, limit: 1000 })
    ).tasks.filter((t) =>
      t.id.startsWith("environments-preview-environment-widgets-"),
    );

  const VERDICTS: Array<[PreviewVerdict, Record<string, unknown>]> = [
    [
      {
        verdict: "met",
        reason: "CI starts the server and sends it requests",
        proof: { workflow: WORKFLOW, job: "boot" },
        starts: "the server",
        tests: "its routes",
      },
      { kind: "dev", status: "blocked", hitl: false, model: "haiku" },
    ],
    [
      { verdict: "gap", missing: "nothing starts the app" },
      { kind: "prd", status: "pending", hitl: true },
    ],
    [
      {
        verdict: "unsure",
        question: "Is the script a real test?",
        recommendation: "treat it as a gap",
        why: "the script only builds",
      },
      { kind: "prd", status: "blocked", hitl: true },
    ],
  ];

  for (const [verdict, shape] of VERDICTS) {
    it(`${verdict.verdict}: stores the task in that shape and does not repeat it`, async () => {
      writeFileSync(
        join(root, WORKFLOW),
        "on: [pull_request]\njobs:\n  boot:\n    steps:\n      - run: ./ci/boot-and-check.sh\n",
      );
      await queue(judgeWith(verdict));
      const [stored, ...more] = await storedPreview();
      expect(more).toEqual([]);
      expect(stored).toMatchObject(shape);
      expect(await queue(judgeWith(verdict))).toEqual([]);
      // still open once its PR is approved
      await prisma.task.updateMany({
        where: { id: stored.id },
        data: { status: "approved" },
      });
      expect(await queue(judgeWith(verdict))).toEqual([]);
      expect((await storedPreview()).length).toBe(1);
    });
  }
});
