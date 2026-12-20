/**
 * task-store/src/human-friction.integration.test.ts
 *
 * Human-friction columns on PullRequest (quality recording 6.3) against a real
 * Postgres DB: the write, the all-or-nothing rule over PATCH /prs/:id, and
 * null (never 0) reads.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const FIELDS = [
  "humanReviewComments",
  "humanChangeRequests",
  "approvalsDismissed",
  "humanFrictionRecordedAt",
] as const;

const FULL = {
  humanReviewComments: 4,
  humanChangeRequests: 1,
  approvalsDismissed: 0,
  humanFrictionRecordedAt: "2026-12-12T10:00:00.000Z",
};

describeOrSkip("PR human-friction fields (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  let app: ReturnType<typeof createTaskStoreApp>;
  let headers: Record<string, string>;

  async function seed(prNumber: number, extra: object = {}) {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "org/hf",
        prNumber,
        ...extra,
      },
    });
  }

  const patch = (id: string, body: unknown) =>
    app.request(`/prs/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  const read = async (id: string) =>
    (await (await app.request(`/prs/${id}`, { headers })).json()) as Record<
      string,
      unknown
    >;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    const tokenService = new TaskTokenService(prisma);
    const rawToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "hf-integration")
    ).rawToken;
    app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: service,
      sessionService: new SessionService(prisma),
    });
    headers = {
      Authorization: `Bearer ${rawToken}`,
      "Content-Type": "application/json",
    };
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("a PR with none of the fields reads all four as null, never 0", async () => {
    const pr = await seed(1);
    const body = await read(pr.id);
    for (const key of FIELDS) expect(body[key]).toBeNull();
    const row = await service.get(SYSTEM_PRINCIPAL, pr.id);
    for (const key of FIELDS) expect(row?.[key]).toBeNull();
  });

  it("PATCH with the three counts and the time stores them; the read returns them", async () => {
    const pr = await seed(2);
    const res = await patch(pr.id, FULL);
    expect(res.status).toBe(200);
    expect(await read(pr.id)).toMatchObject(FULL);
    const row = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(row?.approvalsDismissed).toBe(0);
    expect(row?.humanFrictionRecordedAt).toBe(FULL.humanFrictionRecordedAt);
  });

  it("a count with no time, or the time with no counts, is 400 and nothing is written", async () => {
    const pr = await seed(3);
    const { humanFrictionRecordedAt, ...countsOnly } = FULL;
    expect((await patch(pr.id, countsOnly)).status).toBe(400);
    expect((await patch(pr.id, { humanFrictionRecordedAt })).status).toBe(400);
    expect(
      (await patch(pr.id, { humanReviewComments: 2, state: "merged" })).status,
    ).toBe(400);
    const body = await read(pr.id);
    for (const key of FIELDS) expect(body[key]).toBeNull();
    expect(body.state).not.toBe("merged");
  });

  it("an unrelated PATCH never overwrites stored friction values", async () => {
    const pr = await seed(4, {
      ...FULL,
    });
    expect((await patch(pr.id, { state: "closed" })).status).toBe(200);
    expect(await read(pr.id)).toMatchObject({ ...FULL, state: "closed" });
  });

  it("explicit null friction fields are stripped and never overwrite stored values", async () => {
    const pr = await seed(6, { ...FULL });
    const nulls = Object.fromEntries(FIELDS.map((k) => [k, null]));
    const res = await patch(pr.id, { state: "closed", ...nulls });
    expect(res.status).toBe(200);
    expect(await read(pr.id)).toMatchObject({ ...FULL, state: "closed" });
    const row = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(row?.humanReviewComments).toBe(FULL.humanReviewComments);
    expect(row?.humanFrictionRecordedAt).toBe(FULL.humanFrictionRecordedAt);
  });

  it("a later complete PATCH replaces the stored values", async () => {
    const pr = await seed(5, { ...FULL });
    const next = {
      humanReviewComments: 9,
      humanChangeRequests: 2,
      approvalsDismissed: 1,
      humanFrictionRecordedAt: "2026-12-13T00:00:00.000Z",
    };
    expect((await patch(pr.id, next)).status).toBe(200);
    expect(await read(pr.id)).toMatchObject(next);
  });
});
