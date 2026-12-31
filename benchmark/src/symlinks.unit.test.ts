import { describe, expect, test } from "bun:test";
import { unsafeSymlink } from "./symlinks.ts";

const find = (links: Record<string, string>) =>
  unsafeSymlink(Object.entries(links));

describe("unsafeSymlink", () => {
  test("allows links that stay inside the checkout", () => {
    expect(
      find({
        "a.md": "docs/b.md",
        "docs/up.md": "../CLAUDE.md",
        dir: "docs",
        "via.md": "dir/up.md",
        "dangling.md": "nowhere/at/all",
        "self/root": "..",
      }),
    ).toBeUndefined();
  });

  test.each([
    ["an absolute target", { a: "/etc/passwd" }],
    ["a target above the root", { a: "../outside" }],
    ["a deeper escape", { "d/a": "../../outside" }],
    ["a chain that escapes", { "d/e/root": "../..", a: "d/e/root/../x" }],
    ["a chain through an absolute link", { b: "/tmp", a: "b/x" }],
    ["a target in .git", { a: ".git/config" }],
    ["a target in .GIT", { a: "sub/.GIT" }],
    ["a chain into .git", { "d/up": "..", a: "d/up/.git" }],
    ["a loop", { a: "b", b: "a" }],
    ["an empty target", { a: "" }],
    ["a chain that only folds case", { "d/e/Root": "../..", a: "d/e/root/.." }],
  ])("refuses %s", (_name, links) => {
    expect(find(links)).toBeDefined();
  });
});
