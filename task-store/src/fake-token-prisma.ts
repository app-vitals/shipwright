/**
 * task-store/src/fake-token-prisma.ts
 * In-memory stand-in for the `taskToken` delegate TaskTokenService uses in
 * create() and update(), so tests can assert what was actually stored.
 */

import type { PrismaClient, TaskToken } from "./index.ts";

export function fakeTokenPrisma(seed: Partial<TaskToken>[] = []) {
  const rows: TaskToken[] = seed.map((row, i) => ({
    id: `tok-${i + 1}`,
    token: `hash-${i + 1}`,
    label: null,
    agentId: null,
    readOnly: false,
    createdAt: new Date(0),
    revokedAt: null,
    ...row,
  }));

  const prisma = {
    taskToken: {
      async create({ data }: { data: Partial<TaskToken> }) {
        const row = {
          id: `tok-${rows.length + 1}`,
          createdAt: new Date(0),
          revokedAt: null,
          ...data,
        } as TaskToken;
        rows.push(row);
        return { ...row };
      },
      async findUnique({ where }: { where: { id: string } }) {
        const row = rows.find((r) => r.id === where.id);
        return row ? { ...row } : null;
      },
      async update({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<TaskToken>;
      }) {
        const row = rows.find((r) => r.id === where.id) as TaskToken;
        Object.assign(row, data);
        return { ...row };
      },
    },
  } as unknown as PrismaClient;

  return { prisma, rows };
}
