import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";
/**
 * task-store/src/session-planning.integration.test.ts
 *
 * Integration tests (real Postgres) for PLU-2.3: session owner / homeRepo /
 * the derived `repos`, the `owner` list filter, the session's
 * documents, and document-based scoped-token visibility.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DocumentService } from "./document-service.ts";
import type { PrincipalLookup } from "./owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ADMIN = { agentId: null, repos: null, accountId: null };
const OWNER = "a@example.com";
/** Resolves any @example.com email to a user principal (mem_<local>). */
const lookup: PrincipalLookup = async (email) =>
  email.endsWith("@example.com")
    ? { id: `mem_${email.split("@")[0]}`, type: "user" }
    : null;

describeOrSkip("session planning fields and visibility (integration)", () => {
  let prisma: PrismaClient;
  let sessions: SessionService;
  let docs: DocumentService;
  let tasks: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    sessions = new SessionService(prisma, undefined, undefined, lookup);
    docs = new DocumentService(prisma, lookup);
    tasks = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function registerSpec(
    session: string,
    repo: string,
    repos: string[] = [],
    owner?: string,
  ) {
    return docs.register(
      {
        session,
        kind: "spec",
        number: 1,
        repo,
        path: `planning/${session}/SPEC-0001.md`,
        repos,
        owner,
      },
      "default",
      ADMIN,
    );
  }

  it("a scoped token with a document's target repo in scope sees the task-less session (get and list)", async () => {
    await registerSpec("s1", "org/home", ["org/target"]);
    const scope = { agentId: "agent-x", repos: ["org/target"] };

    const got = await sessions.get("s1", scope, DEFAULT_ACCOUNT_ID);
    expect(got?.slug).toBe("s1");
    expect(got?.documents.map((d) => d.number)).toEqual([1]);

    const listed = await sessions.list(
      { agentScope: scope, state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(listed.sessions.map((s) => s.slug)).toEqual(["s1"]);
  });

  it("a scoped token with the document's home repo in scope sees the session", async () => {
    await registerSpec("s1", "org/home", ["org/target"]);
    const scope = { agentId: "agent-x", repos: ["org/home"] };
    expect((await sessions.get("s1", scope, DEFAULT_ACCOUNT_ID))?.slug).toBe(
      "s1",
    );
  });

  it("a scoped token with none of the document's repos in scope cannot see the session", async () => {
    await registerSpec("s1", "org/home", ["org/target"]);
    const scope = { agentId: "agent-x", repos: ["org/other"] };

    expect(await sessions.get("s1", scope, DEFAULT_ACCOUNT_ID)).toBeNull();
    const listed = await sessions.list(
      { agentScope: scope, state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(listed.sessions).toEqual([]);
  });

  it("a task-visible session only shows the token the documents it can see", async () => {
    await registerSpec("s1", "org/home", ["org/target"]);
    await docs.register(
      {
        session: "s1",
        kind: "plan",
        repo: "org/secret",
        path: "planning/s1/PLAN.md",
      },
      "default",
      ADMIN,
    );
    await tasks.create(
      TEST_PRINCIPAL,
      {
        title: "t",
        status: "pending",
        session: "s1",
        repo: "org/task-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const scope = {
      agentId: "agent-x",
      repos: ["org/task-repo", "org/target"],
    };
    const got = await sessions.get("s1", scope, DEFAULT_ACCOUNT_ID);
    expect(got?.documents.map((d) => d.kind)).toEqual(["spec"]);
  });

  it("documents list: a scoped token sees a document through a target repo", async () => {
    await registerSpec("s1", "org/home", ["org/target"]);
    const viaTarget = await docs.list(
      {},
      { agentId: "test-agent", repos: ["org/target"], accountId: "default" },
    );
    expect(viaTarget.total).toBe(1);
    const none = await docs.list(
      {},
      { agentId: "test-agent", repos: ["org/other"], accountId: "default" },
    );
    expect(none.total).toBe(0);
  });

  it("repos derive from tasks only (document repos are reported on documents), and repo/org filters apply to them", async () => {
    await tasks.create(
      TEST_PRINCIPAL,
      {
        title: "t",
        status: "pending",
        session: "s1",
        repo: "org/task-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await registerSpec("s1", "org/home", ["org/target"]);

    const got = await sessions.get("s1", undefined, DEFAULT_ACCOUNT_ID);
    expect(got?.repos).toEqual(["org/task-repo"]);
    expect(got?.documents.map((d) => d.repo)).toEqual(["org/home"]);

    const byRepo = await sessions.list(
      { repo: "org/task-repo", state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(byRepo.sessions.map((s) => s.slug)).toEqual(["s1"]);
    const byOrg = await sessions.list(
      { org: "nope", state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(byOrg.sessions).toEqual([]);
    const miss = await sessions.list(
      { repo: "org/nope", state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(miss.sessions).toEqual([]);
  });

  it("owner (email) filter resolves to the principal and returns only that owner's sessions", async () => {
    await registerSpec("mine", "org/home", [], OWNER);
    await registerSpec("theirs", "org/home", [], "b@example.com");
    await tasks.create(
      TEST_PRINCIPAL,
      {
        title: "t",
        status: "pending",
        session: "nobody",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const res = await sessions.list(
      { owner: OWNER, state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(res.sessions.map((s) => s.slug)).toEqual(["mine"]);
    expect(res.sessions[0].ownerId).toBe("mem_a");
    // ACM-5.2: the email is not stored, so the response field is null.
    expect(res.sessions[0].owner).toBeNull();
    const none = await sessions.list(
      {
        owner: "nobody@elsewhere.com",
        state: "all",
      },
      SYSTEM_PRINCIPAL,
    );
    expect(none.total).toBe(0);
    expect(res.sessions[0].homeRepo).toBe("org/home");
  });

  it("ownerId filter returns only that principal's sessions (ACM-3.3)", async () => {
    await registerSpec("mine", "org/home", [], OWNER);
    await registerSpec("theirs", "org/home", [], "b@example.com");
    await sessions.update(
      "mine",
      { ownerId: "mem_1" },
      "admin",
      DEFAULT_ACCOUNT_ID,
    );
    await sessions.update(
      "theirs",
      { ownerId: "mem_2" },
      "admin",
      DEFAULT_ACCOUNT_ID,
    );

    const res = await sessions.list(
      { ownerId: "mem_1", state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(res.sessions.map((s) => s.slug)).toEqual(["mine"]);
    expect(res.sessions[0].ownerId).toBe("mem_1");
    expect(
      (await sessions.list({ ownerId: "x", state: "all" }, SYSTEM_PRINCIPAL))
        .total,
    ).toBe(0);
  });

  it("update persists owner and homeRepo and can clear owner/homeRepo", async () => {
    await tasks.create(
      TEST_PRINCIPAL,
      {
        title: "t",
        status: "pending",
        session: "s1",
        repo: "org/a",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const updated = await sessions.update(
      "s1",
      { owner: OWNER, homeRepo: "org/home" },
      "admin",
      DEFAULT_ACCOUNT_ID,
    );
    expect(updated.ownerId).toBe("mem_a");
    expect(updated.homeRepo).toBe("org/home");
    expect(updated.repos).toEqual(["org/a"]);

    const cleared = await sessions.update(
      "s1",
      { owner: null, homeRepo: null },
      "admin",
      DEFAULT_ACCOUNT_ID,
    );
    expect(cleared.ownerId).toBeNull();
    expect(cleared.homeRepo).toBeNull();
    expect(cleared.repos).toEqual(["org/a"]);
  });

  it("sessions with no documents keep their previous shape (empty documents)", async () => {
    await tasks.create(
      TEST_PRINCIPAL,
      {
        title: "t",
        status: "pending",
        session: "s1",
        repo: "org/r",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const got = await sessions.get("s1", undefined, DEFAULT_ACCOUNT_ID);
    expect(got?.repos).toEqual(["org/r"]);
    expect(got?.documents).toEqual([]);
    expect(got?.owner).toBeNull();
    expect(got?.homeRepo).toBeNull();
  });
});
