/**
 * task-store/src/task-data-move.unit.test.ts
 *
 * Pure parts of the task-data move tool (multi-account-3.3): mapping and
 * receipt parsing, and parity between the tables the tool handles and the
 * account-scoped models declared in prisma/schema.prisma.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACCOUNT_SCOPED_TABLES,
  accountScopedModels,
  formatCounts,
  parseMapping,
  parseReceipt,
} from "./task-data-move.ts";

const SCHEMA = readFileSync(
  join(import.meta.dir, "..", "prisma", "schema.prisma"),
  "utf8",
);

describe("account-scoped table coverage", () => {
  it("handles exactly the models in schema.prisma that carry accountId", () => {
    expect([...accountScopedModels(SCHEMA)].sort()).toEqual(
      [...ACCOUNT_SCOPED_TABLES].sort(),
    );
  });

  it("detects a new account-scoped model", () => {
    const extended = `${SCHEMA}\nmodel ExampleThing {\n  id String @id\n  accountId String\n}\n`;
    expect(accountScopedModels(extended)).toContain("ExampleThing");
  });
});

describe("parseMapping", () => {
  it("accepts a list of repo to account entries", () => {
    expect(
      parseMapping({
        repos: [
          { repo: "example-org/app-one", toAccountId: "acct-a" },
          { repo: "example-org/app-two", toAccountId: "acct-b" },
        ],
      }),
    ).toEqual([
      { repo: "example-org/app-one", toAccountId: "acct-a" },
      { repo: "example-org/app-two", toAccountId: "acct-b" },
    ]);
  });

  it("ships an example mapping that parses", () => {
    const example = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "task-data-move.example.json"),
        "utf8",
      ),
    );
    expect(parseMapping(example).length).toBeGreaterThan(0);
  });

  it.each([
    [null, /object/],
    [{}, /repos/],
    [{ repos: [] }, /at least one/],
    [{ repos: [{ repo: "no-slash", toAccountId: "a" }] }, /org\/repo/],
    [{ repos: [{ repo: "example-org/app", toAccountId: "" }] }, /toAccountId/],
    [{ repos: [{ repo: "example-org/app" }] }, /toAccountId/],
    [
      { repos: [{ repo: "example-org/app", toAccountId: "a", extra: 1 }] },
      /unknown field/,
    ],
  ])("rejects %j", (raw, pattern) => {
    expect(() => parseMapping(raw)).toThrow(pattern);
  });

  it("rejects a repo mapped twice, even to the same account", () => {
    expect(() =>
      parseMapping({
        repos: [
          { repo: "example-org/app", toAccountId: "a" },
          { repo: "Example-Org/App", toAccountId: "a" },
        ],
      }),
    ).toThrow(/mapped more than once/);
  });
});

describe("parseReceipt", () => {
  const valid = {
    kind: "shipwright-task-data-move" as const,
    version: 1 as const,
    appliedAt: "2026-01-01T00:00:00.000Z",
    mapping: [{ repo: "example-org/app", toAccountId: "acct-a" }],
    rows: [
      { table: "Task" as const, id: "T-1", from: "default", to: "acct-a" },
    ],
  };

  it("accepts a receipt written by apply", () => {
    expect(parseReceipt(valid)).toEqual(valid);
  });

  it("rejects something that is not a receipt", () => {
    expect(() => parseReceipt({ ...valid, kind: "other" })).toThrow(/receipt/);
  });

  it("rejects a row for a table the tool does not handle", () => {
    expect(() =>
      parseReceipt({
        ...valid,
        rows: [{ table: "Nope", id: "x", from: "a", to: "b" }],
      }),
    ).toThrow(/Nope/);
  });
});

describe("formatCounts", () => {
  it("lists every handled table, marking the checked-only ones", () => {
    const counts = Object.fromEntries(
      ACCOUNT_SCOPED_TABLES.map((t) => [t, 0]),
    ) as Record<(typeof ACCOUNT_SCOPED_TABLES)[number], number>;
    counts.Task = 4;
    const text = formatCounts(counts);
    expect(text).toMatch(/Task\s+4/);
    expect(text).toMatch(/SystemCronDefinition\s+0\s+\(checked, never moved\)/);
  });
});
