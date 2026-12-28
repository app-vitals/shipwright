import { describe, expect, it } from "bun:test";
import {
  collectCronForm,
  collectMaxOpenTasksForm,
  collectScopeForm,
} from "./system-cron-form.ts";

describe("collectScopeForm", () => {
  it("returns undefined when the form carried no scope", () => {
    expect(collectScopeForm({})).toBeUndefined();
  });

  it("'all' clears repos", () => {
    expect(collectScopeForm({ repoScope: "all", repos: ["a/b"] })).toEqual({
      repoScope: "all",
      repos: [],
    });
  });

  it("trims, drops blanks and de-duplicates repos, without validating them", () => {
    expect(
      collectScopeForm({
        repoScope: "selected",
        repos: [" a/b ", "", "a/b", "not a repo", 5],
      }),
    ).toEqual({ repoScope: "selected", repos: ["a/b", "not a repo"] });
  });

  it("passes an unknown scope through for the service to reject", () => {
    expect(collectScopeForm({ repoScope: "some" })?.repoScope as string).toBe(
      "some",
    );
  });
});

describe("collectCronForm", () => {
  const raw = {
    id: " weekly ",
    name: " N ",
    schedule: " 0 9 * * 1 ",
    titleTemplate: " T ",
    descriptionTemplate: " D ",
  };

  it("trims text and defaults the scope to all, without checking any rule", () => {
    expect(collectCronForm(raw, { mode: "create" })).toEqual({
      id: "weekly",
      name: "N",
      schedule: "0 9 * * 1",
      titleTemplate: "T",
      descriptionTemplate: "D",
      repoScope: "all",
      repos: [],
    });
    const blank = collectCronForm({}, { mode: "create" });
    expect(blank).toMatchObject({ id: "", name: "", schedule: "" });
  });

  it("omits the id in edit mode", () => {
    expect("id" in collectCronForm(raw, { mode: "edit" })).toBe(false);
  });
});

describe("collectMaxOpenTasksForm", () => {
  it("returns undefined when the form carried no value", () => {
    expect(collectMaxOpenTasksForm(undefined)).toBeUndefined();
  });

  it.each([
    ["5", 5],
    [" 12 ", 12],
    ["0", 0],
  ])("reads plain digits %j as a number", (raw, value) => {
    expect(collectMaxOpenTasksForm(raw)).toBe(value);
  });

  // Passed through as submitted so the service refuses it (422).
  it.each([[""], ["abc"], ["3.5"], ["1e2"], ["-1"], ["0x10"], ["1 000"]])(
    "never turns %j into a number",
    (raw) => {
      expect(collectMaxOpenTasksForm(raw) as unknown).toBe(raw);
    },
  );
});
