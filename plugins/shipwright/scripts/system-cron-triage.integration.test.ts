/**
 * system-cron-triage.ts against a real task-store app (real Postgres):
 * createTaskStoreApp on a local Bun.serve, with every command's paged reads
 * run over more rows than a page.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SYSTEM_PRINCIPAL } from "../../../task-store/src/access-policy.ts";
import { createTaskStoreApp } from "../../../task-store/src/app.ts";
import { DEFAULT_ACCOUNT_ID } from "../../../task-store/src/default-account.ts";
import { PatrolFindingService } from "../../../task-store/src/patrol-finding-service.ts";
import {
  createPrismaClient,
  type PrismaClient,
} from "../../../task-store/src/prisma-client.ts";
import { SessionService } from "../../../task-store/src/session-service.ts";
import { SystemCronService } from "../../../task-store/src/system-cron-service.ts";
import { TaskService } from "../../../task-store/src/task-service.ts";
import { TaskTokenService } from "../../../task-store/src/token-service.ts";
import { main } from "./system-cron-triage.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const SCRIPT = join(import.meta.dir, "system-cron-triage.ts");
const ME = "me@example.com";

describeOrSkip("system-cron-triage (integration)", () => {
  let prisma: PrismaClient;
  let token: string;
  let server: ReturnType<typeof Bun.serve>;
  let requests: URL[];
  /** Every PATCH body, as sent. */
  let patches: unknown[];
  /** Return a Response to stand in for the real one (failure injection). */
  let intercept: ((url: URL) => Response | undefined) | undefined;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.patrolFinding.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
    await prisma.taskToken.deleteMany();
    token = (
      await new TaskTokenService(prisma).create(SYSTEM_PRINCIPAL, "sct-admin")
    ).rawToken;
    const taskService = new TaskService(
      prisma,
      undefined,
      undefined,
      undefined,
      async (email) => (email === ME ? { id: "mem_me", type: "user" } : null),
    );
    const app = createTaskStoreApp({
      taskService,
      tokenService: new TaskTokenService(prisma),
      sessionService: new SessionService(prisma),
      systemCronService: new SystemCronService(prisma),
      patrolFindingService: new PatrolFindingService(prisma),
    });
    requests = [];
    patches = [];
    intercept = undefined;
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        requests.push(url);
        if (req.method === "PATCH") patches.push(await req.clone().json());
        return intercept?.(url) ?? app.fetch(req);
      },
    });
  });

  afterEach(async () => {
    server.stop(true);
    await prisma.$disconnect();
  });

  let seq = 0;
  async function seed(id: string, over: Record<string, unknown> = {}) {
    seq += 1;
    await prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: `title ${id}`,
        status: "blocked",
        blockedReason: "needs-review: which one?",
        repo: "org/r",
        originKind: "cron",
        originRef: "entropy-patrol",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, seq)),
        ...over,
      },
    });
  }

  const storeEnv = () => ({
    SHIPWRIGHT_TASK_STORE_URL: `http://localhost:${server.port}`,
    SHIPWRIGHT_TASK_STORE_TOKEN: token,
  });

  /** One command, in this process so coverage counts it. */
  async function cli(args: string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const code = await main(args, {
      env: { ...storeEnv(), ...env },
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
    expect(out + err).not.toContain(token);
    return { code, out, err };
  }

  async function json(args: string[]) {
    const r = await cli([...args, "--json"]);
    return { ...r, body: JSON.parse(r.out) };
  }

  const metadataOf = async (id: string) =>
    (await prisma.task.findUniqueOrThrow({ where: { id } })).metadata as Record<
      string,
      // biome-ignore lint/suspicious/noExplicitAny: free-form test reads
      any
    >;

  const listedIds = async (...args: string[]) => {
    const r = await json(["list", "--page-size", "2", ...args]);
    expect(r.code).toBe(0);
    expect(r.body.incomplete).toBeNull();
    return r.body.items.map((i: { id: string }) => i.id);
  };

  it("list: waiting items oldest first, across pages, with counts and filters", async () => {
    await seed("review");
    await seed("plan", { status: "pending", hitl: true, blockedReason: null });
    await seed("dep", { status: "pending", hitl: false });
    await seed("dep-wait", {
      status: "pending",
      hitl: true,
      blockedReason: null,
      dependencies: ["dep"],
    });
    await seed("claimed", { claimedBy: "agent-1" });
    await seed("held", {
      metadata: { systemCronTriage: { outcome: "held" } },
    });
    await seed("manual", { originKind: "human", originRef: null });
    await seed("other-patrol", { originRef: "environments", repo: "org/s" });
    await prisma.systemCronDefinition.create({
      data: {
        id: "custom-cron",
        accountId: DEFAULT_ACCOUNT_ID,
        name: "Custom",
        schedule: "0 0 * * *",
        timezone: "UTC",
        titleTemplate: "t",
        descriptionTemplate: "d",
      },
    });
    await seed("custom", { originRef: "custom-cron" });

    expect(await listedIds()).toEqual([
      "review",
      "plan",
      "other-patrol",
      "custom",
    ]);
    const pages = requests.filter((u) => u.pathname === "/tasks");
    expect(pages.length).toBeGreaterThan(2);
    for (const u of pages) {
      expect(u.searchParams.get("limit")).toBe("2");
      expect(u.searchParams.get("fields")).not.toContain("description");
    }

    expect(await listedIds("--include-held")).toContain("held");
    expect(await listedIds("--patrol", "environments")).toEqual([
      "other-patrol",
    ]);
    expect(await listedIds("--repo", "org/s")).toEqual(["other-patrol"]);
    expect(await listedIds("--account", "no-such-account")).toEqual([]);

    const text = await cli(["list"]);
    expect(text.out).toContain("review  [entropy-patrol]  review  blocked");
    expect(text.out).toContain("entropy-patrol: 2");
  });

  it("list: hides another person's items when the requester is known", async () => {
    for (const [slug, ownerId] of [
      ["s-mine", "mem_me"],
      ["s-theirs", "mem_other"],
    ]) {
      await prisma.session.create({
        data: {
          slug: slug as string,
          accountId: DEFAULT_ACCOUNT_ID,
          ownerId,
          ownerType: "user",
        },
      });
    }
    await seed("mine", { session: "s-mine" });
    await seed("theirs", { session: "s-theirs" });
    await seed("nobody");
    for (const id of ["mine-2", "mine-3"]) {
      await seed(id, { session: "s-mine" });
    }

    expect(await listedIds("--me", ME)).toEqual([
      "mine",
      "nobody",
      "mine-2",
      "mine-3",
    ]);
    // The owner lookup is paged too.
    expect(
      requests.some(
        (u) => u.searchParams.has("owner") && u.searchParams.has("cursor"),
      ),
    ).toBe(true);
    const all = await json(["list", "--me", ME, "--include-others"]);
    expect(
      all.body.items.map((i: { id: string; owner: string }) => [i.id, i.owner]),
    ).toEqual([
      ["mine", "mine"],
      ["theirs", "other"],
      ["nobody", "unowned"],
      ["mine-2", "mine"],
      ["mine-3", "mine"],
    ]);

    // An email the store cannot resolve hides nothing and says so.
    const unknown = await json(["list", "--me", "who@example.com"]);
    expect(unknown.body.items).toHaveLength(5);
    expect(unknown.body.warnings[0]).toContain("could not tell");

    // Nor does a lookup that fails after its first page.
    intercept = (u) =>
      u.searchParams.has("owner") && u.searchParams.has("cursor")
        ? new Response("boom", { status: 500 })
        : undefined;
    const partial = await json(["list", "--me", ME, "--page-size", "2"]);
    expect(partial.code).toBe(0);
    expect(partial.body.items.map((i: { id: string }) => i.id)).toEqual([
      "mine",
      "theirs",
      "nobody",
      "mine-2",
      "mine-3",
    ]);
    expect(partial.body.warnings[0]).toContain("could not tell");
  });

  it("list: a failed page or a degraded scope is reported as incomplete", async () => {
    await seed("a");
    await seed("b");
    await seed("c");
    intercept = (u) =>
      u.searchParams.has("cursor")
        ? new Response("boom", { status: 500 })
        : undefined;
    const failed = await json(["list", "--page-size", "2"]);
    expect(failed.code).toBe(1);
    expect(failed.body.incomplete).toContain("HTTP 500");
    const text = await cli(["list", "--page-size", "2"]);
    expect(text.out.startsWith("INCOMPLETE")).toBe(true);

    intercept = (u) =>
      u.pathname === "/tasks"
        ? Response.json({ tasks: [], nextCursor: null, scopeDegraded: true })
        : undefined;
    const degraded = await json(["list"]);
    expect(degraded.code).toBe(1);
    expect(degraded.body.incomplete).toContain("scope");
  });

  it("list: unreadable custom crons are reported as incomplete", async () => {
    await seed("built-in");
    await seed("custom", { originRef: "custom-cron" });
    intercept = (u) =>
      u.pathname === "/system-crons"
        ? new Response("boom", { status: 500 })
        : undefined;
    const r = await json(["list"]);
    expect(r.code).toBe(1);
    expect(r.body.incomplete).toBe("GET /system-crons failed: HTTP 500");
    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual(["built-in"]);
  });

  it("list: a 404 from the custom-cron route still lists the built-in items", async () => {
    await seed("built-in");
    await seed("custom", { originRef: "custom-cron" });
    intercept = (u) =>
      u.pathname === "/system-crons"
        ? new Response("not found", { status: 404 })
        : undefined;
    const r = await json(["list"]);
    expect(r.code).toBe(0);
    expect(r.body.incomplete).toBeNull();
    expect(r.body.warnings).toEqual([
      expect.stringContaining("custom crons were not checked"),
    ]);
    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual(["built-in"]);
    const text = await cli(["list"]);
    expect(text.out).toContain("warning: custom crons were not checked");

    // A custom name is refused, and the refusal says why.
    const refused = await cli(["list", "--patrol", "custom-cron"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("custom crons could not be checked");
    // A built-in name is accepted without the route.
    const builtIn = await json(["list", "--patrol", "entropy-patrol"]);
    expect(builtIn.code).toBe(0);
    expect(builtIn.body.counts).toEqual({ "entropy-patrol": 1 });
  });

  it("missed: a built-in name is accepted when the custom-cron route is a 404", async () => {
    await seed("t1");
    intercept = (u) =>
      u.pathname === "/system-crons"
        ? new Response("not found", { status: 404 })
        : undefined;
    const before = requests.length;
    const ok = await cli([
      "missed",
      "t1",
      "--patrol",
      "security-patrol",
      "--text",
      "open redirect",
    ]);
    expect(ok.code).toBe(0);
    expect(
      requests.slice(before).some((u) => u.pathname === "/system-crons"),
    ).toBe(false);
    const refused = await cli([
      "missed",
      "t1",
      "--patrol",
      "custom-cron",
      "--text",
      "x",
    ]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("custom crons could not be checked");
    expect((await metadataOf("t1")).systemCronTriage.improvements).toHaveLength(
      1,
    );
  });

  it("improvements: works with the custom-cron route unreachable", async () => {
    await seed("t1", {
      metadata: {
        systemCronTriage: {
          improvements: [
            { id: "x1", area: "skill", text: "t", at: "2026-01-01T00:00:00Z" },
          ],
        },
      },
    });
    intercept = (u) =>
      u.pathname === "/system-crons"
        ? new Response("not found", { status: 404 })
        : undefined;
    const r = await json(["improvements"]);
    expect(r.code).toBe(0);
    expect(r.body.items).toHaveLength(1);
  });

  it("show: the patrol, text, metadata and related finding", async () => {
    await seed("t1", {
      description: "the task text",
      metadata: { errorPatrol: { x: 1 } },
    });
    const findings = new PatrolFindingService(prisma);
    await findings.upsertBatch(
      {
        accountId: DEFAULT_ACCOUNT_ID,
        cronId: "entropy-patrol",
        repo: "org/r",
        // More than one page, so the related one is found past the first.
        findings: Array.from({ length: 25 }, (_, i) => ({
          fingerprint: `f${i}`,
          status: "open" as const,
          taskId: i === 0 || i === 24 ? "t1" : "someone-else",
        })),
      },
      SYSTEM_PRINCIPAL,
    );
    const r = await json(["show", "t1"]);
    expect(r.code).toBe(0);
    expect(r.body.patrol).toBe("entropy-patrol");
    expect(r.body.task.description).toBe("the task text");
    expect(r.body.task.metadata).toEqual({ errorPatrol: { x: 1 } });
    expect(
      r.body.findings.map((f: { fingerprint: string }) => f.fingerprint),
    ).toEqual(expect.arrayContaining(["f0", "f24"]));
    expect(r.body.findings).toHaveLength(2);
    expect(
      requests.some(
        (u) =>
          u.pathname === "/patrol-findings" && u.searchParams.has("cursor"),
      ),
    ).toBe(true);
    const text = await cli(["show", "t1"]);
    expect(text.out).toContain("patrol: entropy-patrol");
    expect(text.out).toContain("the task text");

    expect((await cli(["show", "nope"])).code).toBe(1);
  });

  it("record: writes only its own key and keeps earlier improvements", async () => {
    await seed("t1", { metadata: { leakPatrol: { a: 1 }, other: [1] } });
    const base = ["record", "t1", "--expect-status", "blocked"];
    const first = await cli([
      ...base,
      "--outcome",
      "held",
      "--reason",
      "ask later",
      "--improvement",
      "task-text=name the file",
    ]);
    expect(first.code).toBe(0);
    const second = await cli([
      ...base,
      "--outcome",
      "accepted-risk",
      "--reason",
      "fine",
      "--improvement",
      "routing=should be auto",
    ]);
    expect(second.code).toBe(0);

    const meta = await metadataOf("t1");
    expect(meta.leakPatrol).toEqual({ a: 1 });
    expect(meta.other).toEqual([1]);
    // Only its own key is sent: the rest could be stale by the time it lands.
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual({
      metadata: { systemCronTriage: meta.systemCronTriage },
    });
    expect(meta.systemCronTriage.outcome).toBe("accepted-risk");
    expect(meta.systemCronTriage.reason).toBe("fine");
    expect(Date.parse(meta.systemCronTriage.at)).not.toBeNaN();
    expect(
      meta.systemCronTriage.improvements.map((i: { area: string }) => i.area),
    ).toEqual(["task-text", "routing"]);
    const task = await prisma.task.findUniqueOrThrow({ where: { id: "t1" } });
    expect(task.status).toBe("blocked");
  });

  it("record: a task that moved on is reported, not recorded", async () => {
    await seed("t1", { status: "done" });
    const r = await cli([
      "record",
      "t1",
      "--expect-status",
      "blocked",
      "--outcome",
      "fixed",
      "--reason",
      "r",
    ]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("moved on");
    expect(await metadataOf("t1")).toBeNull();
  });

  it("record: rejects bad input before writing", async () => {
    await seed("t1");
    const base = [
      "record",
      "t1",
      "--expect-status",
      "blocked",
      "--outcome",
      "fixed",
      "--reason",
      "r",
    ];
    for (const [args, message] of [
      [["--outcome", "nope"], "unknown outcome"],
      [["--improvement", "nope=x"], "unknown area"],
      [["--reason", "x".repeat(501)], "500"],
      [
        Array.from({ length: 21 }, (_, i) => [
          "--improvement",
          `skill=${i}`,
        ]).flat(),
        "at most 20",
      ],
      [["--bogus"], "bogus"],
    ] as const) {
      const r = await cli([...base, ...args]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(message);
    }
    expect(await metadataOf("t1")).toBeNull();
  });

  it("missed, improvements and planned: all state lives in the store", async () => {
    await seed("t1");
    await seed("m1", { originKind: "human", originRef: null, status: "done" });
    for (let i = 0; i < 4; i++) await seed(`filler-${i}`);
    await cli([
      "record",
      "t1",
      "--expect-status",
      "blocked",
      "--outcome",
      "wrong",
      "--reason",
      "not real",
      "--improvement",
      "detection=ignore generated files",
    ]);
    const missed = await cli([
      "missed",
      "m1",
      "--patrol",
      "security-patrol",
      "--text",
      "open redirect",
    ]);
    expect(missed.code).toBe(0);
    expect(
      (await cli(["missed", "m1", "--patrol", "nope", "--text", "x"])).code,
    ).toBe(2);

    // Each run reads the store again; the script keeps nothing itself.
    const listed = await json(["improvements", "--page-size", "2"]);
    expect(listed.code).toBe(0);
    expect(listed.body.incomplete).toBeNull();
    const items = listed.body.items as Array<{
      ref: string;
      taskId: string;
      missedBy?: string;
    }>;
    expect(items.map((i) => [i.taskId, i.missedBy])).toEqual([
      ["t1", undefined],
      ["m1", "security-patrol"],
    ]);
    const [a, b] = items.map((i) => i.ref) as [string, string];

    const bad = await cli([
      "planned",
      a,
      "t1#nope",
      "--session",
      "s1",
      "--spec",
      "1",
    ]);
    expect(bad.code).toBe(2);
    expect((await json(["improvements"])).body.items).toHaveLength(2);

    expect(
      (await cli(["planned", a, "--session", "s1", "--spec", "1"])).code,
    ).toBe(0);
    expect((await cli(["planned", b, "--dropped", "not worth it"])).code).toBe(
      0,
    );
    expect((await json(["improvements"])).body.items).toEqual([]);

    const t1 = (await metadataOf("t1")).systemCronTriage;
    expect(t1.outcome).toBe("wrong");
    expect(t1.improvements[0].planned).toMatchObject({
      session: "s1",
      spec: "1",
    });
    const m1 = (await metadataOf("m1")).systemCronTriage;
    expect(m1.improvements[0].dropped.reason).toBe("not worth it");

    intercept = (u) =>
      u.searchParams.has("cursor")
        ? new Response("", { status: 502 })
        : undefined;
    const partial = await json(["improvements", "--page-size", "2"]);
    expect(partial.code).toBe(1);
    expect(partial.body.incomplete).toContain("HTTP 502");
  });

  it("missed: keeps the task's saved outcome, reason and improvements", async () => {
    await seed("t1");
    const recorded = await cli([
      "record",
      "t1",
      "--expect-status",
      "blocked",
      "--outcome",
      "held",
      "--reason",
      "ask later",
      "--improvement",
      "task-text=name the file",
    ]);
    expect(recorded.code).toBe(0);
    const missed = await cli([
      "missed",
      "t1",
      "--patrol",
      "security-patrol",
      "--text",
      "open redirect",
    ]);
    expect(missed.code).toBe(0);

    const entry = (await metadataOf("t1")).systemCronTriage;
    expect(entry.outcome).toBe("held");
    expect(entry.reason).toBe("ask later");
    expect(entry.improvements).toMatchObject([
      { area: "task-text", text: "name the file" },
      {
        area: "detection",
        text: "open redirect",
        missedBy: "security-patrol",
      },
    ]);
  });

  it("planned: marks only the named improvement and never re-resolves it", async () => {
    await seed("t1");
    const recorded = await cli([
      "record",
      "t1",
      "--expect-status",
      "blocked",
      "--outcome",
      "wrong",
      "--reason",
      "not real",
      "--improvement",
      "detection=ignore generated files",
      "--improvement",
      "routing=should be auto",
    ]);
    expect(recorded.code).toBe(0);
    const openRefs = async () =>
      (await json(["improvements"])).body.items.map(
        (i: { ref: string }) => i.ref,
      );
    const refs = await openRefs();
    expect(refs).toHaveLength(2);
    const [first, second] = refs as [string, string];

    const planned = await json([
      "planned",
      first,
      "--session",
      "s1",
      "--spec",
      "1",
    ]);
    expect(planned.code).toBe(0);
    expect(planned.body).toEqual({ planned: [first], alreadyResolved: [] });
    expect(await openRefs()).toEqual([second]);

    const before = (await metadataOf("t1")).systemCronTriage;
    expect(before.improvements[0].planned).toMatchObject({
      session: "s1",
      spec: "1",
    });
    const again = await json(["planned", first, "--dropped", "changed mind"]);
    expect(again.code).toBe(0);
    expect(again.body).toEqual({ dropped: [], alreadyResolved: [first] });
    expect((await metadataOf("t1")).systemCronTriage).toEqual(before);
    expect(await openRefs()).toEqual([second]);
  });

  it("runs as a script", async () => {
    await seed("t1");
    // Async spawn: the server answering the CLI lives in this process.
    const proc = Bun.spawn(["bun", "run", SCRIPT, "list"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...storeEnv() } as Record<string, string>,
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain("1 waiting");
    expect(out).not.toContain(token);
  });

  it("needs the store env vars", async () => {
    const r = await cli(["list"], { SHIPWRIGHT_TASK_STORE_URL: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("SHIPWRIGHT_TASK_STORE_URL");
  });
});
