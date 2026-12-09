/**
 * task-store/src/routes/readiness-catalogue.smoke.test.ts
 *
 * Smoke tests for GET /readiness/catalogue (RDY-13.2) via in-process
 * app.request(). The endpoint serves the shared readiness catalogue and
 * system-cron text modules verbatim; these tests assert shape and
 * completeness against DEFAULT_SYSTEM_CRONS and READINESS_OWNERS.
 */

import { describe, expect, it } from "bun:test";
import {
  CRON_JOINS_AT,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_LEVELS,
  READINESS_OWNERS,
} from "../../../plugins/shipwright/scripts/readiness-catalogue.ts";
import { createTaskStoreApp } from "../app.ts";
import type { SessionServiceLike } from "../session-service.ts";
import { DEFAULT_SYSTEM_CRONS } from "../system-cron-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

function proxyService<T extends object>(): T {
  return new Proxy({} as T, {
    get() {
      return async () => {
        throw new Error("not implemented");
      };
    },
  });
}

function fakeTokenService(): TokenServiceLike {
  return {
    async create() {
      throw new Error("not implemented");
    },
    async validate(raw: string) {
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
      return raw === ADMIN_TOKEN ? { id: "tok-1", agentId: null } : null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
}

function makeApp() {
  return createTaskStoreApp({
    taskService: proxyService<TaskServiceLike>(),
    tokenService: fakeTokenService(),
    sessionService: proxyService<SessionServiceLike>(),
  });
}

type Body = {
  version: number;
  levels: { level: number; question: string }[];
  checks: { id: string; title: string; level: number; owner: string }[];
  systemCrons: { id: string; summary: string; docsAnchor: string }[];
  owners: {
    id: string;
    joinsAt: number;
    levels: {
      level: number;
      description: string;
      docsAnchor: string;
      notYet: boolean;
    }[];
  }[];
};

async function get(headers?: Record<string, string>) {
  const res = await makeApp().request("/readiness/catalogue", { headers });
  return res;
}

describe("GET /readiness/catalogue (smoke)", () => {
  it("401 without a token", async () => {
    expect((await get()).status).toBe(401);
  });

  it("401 with an unknown token", async () => {
    expect((await get({ Authorization: "Bearer nope" })).status).toBe(401);
  });

  it("200 for agent and admin tokens with identical content", async () => {
    const a = await get(agent);
    const b = await get(admin);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toEqual(await b.json());
  });

  it("returns version, five levels and every check", async () => {
    const body = (await (await get(admin)).json()) as Body;
    expect(body.version).toBe(READINESS_CATALOGUE_VERSION);
    expect(body.levels).toEqual(
      ([1, 2, 3, 4, 5] as const).map((level) => ({
        level,
        question: READINESS_LEVELS[level],
      })),
    );
    expect(body.checks).toEqual(
      READINESS_CATALOGUE.map(({ id, title, level, owner }) => ({
        id,
        title,
        level,
        owner,
      })),
    );
  });

  it("has a summary and docs anchor for every default system cron", async () => {
    const body = (await (await get(admin)).json()) as Body;
    for (const def of DEFAULT_SYSTEM_CRONS) {
      const entry = body.systemCrons.find((c) => c.id === def.id);
      expect(entry, def.id).toBeDefined();
      expect(entry?.summary.length).toBeGreaterThan(0);
      expect(entry?.docsAnchor.length).toBeGreaterThan(0);
    }
  });

  it("has joins-at and a description per level 1-5 for every owning cron", async () => {
    const body = (await (await get(admin)).json()) as Body;
    expect(body.owners.map((o) => o.id)).toEqual([...READINESS_OWNERS]);
    for (const owner of READINESS_OWNERS) {
      const entry = body.owners.find((o) => o.id === owner);
      expect(entry?.joinsAt).toBe(CRON_JOINS_AT[owner]);
      expect(entry?.levels.map((l) => l.level)).toEqual([1, 2, 3, 4, 5]);
      for (const l of entry?.levels ?? []) {
        expect(l.description.length).toBeGreaterThan(0);
        expect(l.docsAnchor).toBe(`${owner}-level-${l.level}`);
        expect(l.notYet).toBe(l.level < CRON_JOINS_AT[owner]);
      }
    }
  });
});
