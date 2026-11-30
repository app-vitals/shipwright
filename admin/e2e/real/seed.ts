/**
 * admin/e2e/real/seed.ts
 *
 * Seeds the two real databases: accounts, role users and agents in the admin
 * database; tasks, PRs and sessions in the task-store database. Rows sit
 * inside and outside the member's repos and in a second account. Clears
 * those tables first, so it is re-runnable against the same databases.
 */

import { createAdminPrismaClient } from "@app-vitals/agent-admin/prisma-client";
import { createPrismaClient } from "../../../task-store/src/prisma-client.ts";
import { legacyEmailKey } from "../../src/platform-row-mocks.fixtures.ts";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  QUEUE_TITLES,
  REPOS,
  TITLES,
  USERS,
} from "./config.ts";

export const AGENTS = {
  /** Account A; the member is on it. Repo: REPOS.memberA. */
  a1: { id: "e2e-agent-a1", name: "E2E Agent A1" },
  /** Account A; the member is NOT on it. Repo: REPOS.accountAOnly. */
  a2: { id: "e2e-agent-a2", name: "E2E Agent A2" },
  /** Account A; has no repos. The repo-less member is on it. */
  a3: { id: "e2e-agent-a3", name: "E2E Agent A3" },
  /** Account B. Repo: REPOS.accountB. */
  b1: { id: "e2e-agent-b1", name: "E2E Agent B1" },
} as const;

async function seedAdmin(url: string): Promise<void> {
  const prisma = createAdminPrismaClient(url);
  try {
    // Start clean so a local re-run against the same databases works.
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    await prisma.account.createMany({
      data: [
        { id: ACCOUNT_A, name: "E2E Account A", maxAgents: 5 },
        { id: ACCOUNT_B, name: "E2E Account B", maxAgents: 5 },
      ],
    });
    await prisma.accountMember.createMany({
      data: [
        { accountId: ACCOUNT_A, email: USERS.owner.email, role: "owner" },
        { accountId: ACCOUNT_A, email: USERS.member.email, role: "member" },
        {
          accountId: ACCOUNT_A,
          email: USERS.memberNoRepos.email,
          role: "member",
        },
        { accountId: ACCOUNT_B, email: USERS.otherOwner.email, role: "owner" },
      ],
    });
    await prisma.agent.createMany({
      data: [
        {
          ...AGENTS.a1,
          specialty: "coding",
          repos: [REPOS.memberA],
          accountId: ACCOUNT_A,
        },
        {
          ...AGENTS.a2,
          specialty: "coding",
          repos: [REPOS.accountAOnly],
          accountId: ACCOUNT_A,
        },
        {
          ...AGENTS.a3,
          specialty: "coding",
          repos: [],
          accountId: ACCOUNT_A,
        },
        {
          ...AGENTS.b1,
          specialty: "coding",
          repos: [REPOS.accountB],
          accountId: ACCOUNT_B,
        },
      ],
    });
    // Agent membership is keyed by the AccountMember id, not the email.
    const member = await prisma.accountMember.findUniqueOrThrow({
      where: { email: USERS.member.email },
    });
    const noRepos = await prisma.accountMember.findUniqueOrThrow({
      where: { email: USERS.memberNoRepos.email },
    });
    await prisma.agentMember.createMany({
      data: [
        {
          agentId: AGENTS.a1.id,
          ...legacyEmailKey(prisma.agentMember, "email", USERS.member.email),
          memberId: member.id,
        },
        {
          agentId: AGENTS.a3.id,
          ...legacyEmailKey(
            prisma.agentMember,
            "email",
            USERS.memberNoRepos.email,
          ),
          memberId: noRepos.id,
        },
      ],
    });
    // One work-queue item per repo-bearing agent, so the Queue & Activity
    // pages have rows to show (or hide) per agent.
    const computedAt = new Date("2026-01-01T00:00:00.000Z");
    const queued = [
      { agent: AGENTS.a1, key: "member", title: QUEUE_TITLES.memberRepo },
      { agent: AGENTS.a2, key: "outside", title: QUEUE_TITLES.accountAOnly },
      { agent: AGENTS.b1, key: "other", title: QUEUE_TITLES.otherAccount },
    ];
    for (const q of queued) {
      await prisma.agentWorkQueueSnapshot.create({
        data: {
          agentId: q.agent.id,
          computedAt,
          items: [
            {
              type: "task",
              id: `e2e-task-${q.key}`,
              title: q.title,
              phase: "dev-task",
              age: computedAt.toISOString(),
            },
          ],
        },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}

async function seedTaskStore(url: string): Promise<void> {
  const prisma = createPrismaClient(url);
  try {
    await prisma.pullRequest.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    const rows = [
      {
        key: "member",
        title: TITLES.taskInMemberRepo,
        repo: REPOS.memberA,
        accountId: ACCOUNT_A,
        pr: 101,
      },
      {
        key: "outside",
        title: TITLES.taskOutsideMemberRepo,
        repo: REPOS.accountAOnly,
        accountId: ACCOUNT_A,
        pr: 102,
      },
      {
        key: "other",
        title: TITLES.taskOtherAccount,
        repo: REPOS.accountB,
        accountId: ACCOUNT_B,
        pr: 103,
      },
    ];
    for (const r of rows) {
      const session = `e2e-session-${r.key}`;
      await prisma.session.create({
        data: {
          slug: session,
          title: `E2E session ${r.key}`,
          accountId: r.accountId,
          homeRepo: r.repo,
        },
      });
      await prisma.task.create({
        data: {
          id: `e2e-task-${r.key}`,
          accountId: r.accountId,
          title: r.title,
          status: "pending",
          repo: r.repo,
          session,
          type: "feature",
        },
      });
      await prisma.pullRequest.create({
        data: {
          id: `e2e-pr-${r.key}`,
          accountId: r.accountId,
          repo: r.repo,
          prNumber: r.pr,
          title: `E2E PR ${r.key}`,
        },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}

export async function seedAll(urls: {
  admin: string;
  taskStore: string;
}): Promise<void> {
  await seedAdmin(urls.admin);
  await seedTaskStore(urls.taskStore);
}
