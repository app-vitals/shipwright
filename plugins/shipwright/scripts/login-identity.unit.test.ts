/**
 * plugins/shipwright/scripts/login-identity.unit.test.ts
 *
 * Unit tests for canonicalLogin() and getOwnCanonicalLogin().
 */

import { describe, expect, test } from "bun:test";
import {
  canonicalLogin,
  getOwnCanonicalLogin,
  viewerQuery,
} from "./login-identity.ts";

describe("canonicalLogin", () => {
  test("maps the three observed bot forms to the same value", () => {
    expect(canonicalLogin("my-bot[bot]")).toBe("my-bot");
    expect(canonicalLogin("app/my-bot")).toBe("my-bot");
    expect(canonicalLogin("my-bot")).toBe("my-bot");
  });

  test("passes PAT logins through, lowercased", () => {
    expect(canonicalLogin("DaveDev")).toBe("davedev");
  });
});

describe("getOwnCanonicalLogin", () => {
  test("resolves via GraphQL viewer and canonicalizes", () => {
    const calls: string[][] = [];
    const login = getOwnCanonicalLogin("acme/widgets", (args) => {
      calls.push(args);
      return JSON.stringify({ data: { viewer: { login: "My-Bot[bot]" } } });
    });
    expect(login).toBe("my-bot");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("graphql");
    expect(calls.flat().join(" ")).not.toContain("/user");
    expect(calls[0].join(" ")).toContain(
      'repository(owner: "acme", name: "widgets")',
    );
  });

  test("rejects a repo that is not org/repo", () => {
    expect(() => getOwnCanonicalLogin("widgets", () => "{}")).toThrow(
      "org/repo",
    );
  });

  test("throws when viewer has no login", () => {
    expect(() =>
      getOwnCanonicalLogin("acme/widgets", () => JSON.stringify({ data: {} })),
    ).toThrow("no login");
  });
});

describe("viewerQuery", () => {
  test("names the target repository alongside viewer", () => {
    const q = viewerQuery("acme/widgets");
    expect(q).toContain("viewer { login }");
    expect(q).toContain('repository(owner: "acme", name: "widgets")');
  });

  test("rejects injection-shaped input", () => {
    expect(() => viewerQuery('a/b") { id } x(y: "')).toThrow("org/repo");
  });
});
