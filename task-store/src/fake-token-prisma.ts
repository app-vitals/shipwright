/**
 * task-store/src/fake-token-prisma.ts
 * In-memory stand-in for the `taskToken` delegate TaskTokenService uses in
 * create(), update(), list() and validate(), so tests can assert what was actually
 * stored.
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
    lastUsedAt: null,
    ...row,
  }));

  const prisma = {
    taskToken: {
      async create({ data }: { data: Partial<TaskToken> }) {
        const row = {
          id: `tok-${rows.length + 1}`,
          createdAt: new Date(0),
          revokedAt: null,
          lastUsedAt: null,
          ...data,
        } as TaskToken;
        rows.push(row);
        return { ...row };
      },
      async findUnique({ where }: { where: { id?: string; token?: string } }) {
        const row = rows.find((r) =>
          where.id !== undefined ? r.id === where.id : r.token === where.token,
        );
        return row ? { ...row } : null;
      },
      async findMany() {
        return rows.map((r) => ({ ...r }));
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
      async updateMany({
        where,
        data,
      }: {
        where: {
          id: string;
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: Date } }];
        };
        data: Partial<TaskToken>;
      }) {
        const cutoff = where.OR[1].lastUsedAt.lt;
        const matches = rows.filter(
          (r) =>
            r.id === where.id &&
            r.revokedAt === null &&
            (r.lastUsedAt === null || r.lastUsedAt < cutoff),
        );
        for (const row of matches) Object.assign(row, data);
        return { count: matches.length };
      },
    },
  } as unknown as PrismaClient;

  return { prisma, rows };
}
