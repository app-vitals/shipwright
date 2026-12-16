import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateDispatchGate,
  type GateInput,
  parseReviewTypes,
  type RequiredStep,
} from "./dispatch-gate.ts";

const stepsDir = join(import.meta.dir, "../../../plugins/shipwright/references/required-steps");
const load = (n: string): RequiredStep[] =>
  JSON.parse(readFileSync(join(stepsDir, `${n}.json`), "utf8")).steps;
const rows = (...t: string[]) => t.map((subagent_type) => ({ subagent_type }));

const review = (over: Partial<GateInput> = {}): GateInput => ({
  phase: "review",
  mode: "enforce",
  telemetry: [],
  markers: [],
  configuredReviewTypes: ["shipwright:code-reviewer"],
  requiredSteps: load("review"),
  ...over,
});
const dev = (over: Partial<GateInput> = {}): GateInput => ({
  phase: "dev-task",
  mode: "enforce",
  telemetry: [],
  markers: [],
  requiredSteps: load("dev-task"),
  ...over,
});

describe("evaluateDispatchGate", () => {
  it("review: missing configured type is a miss naming it", () => {
    const r = evaluateDispatchGate(
      review({
        configuredReviewTypes: ["shipwright:code-reviewer", "acme:security"],
        telemetry: rows("shipwright:code-reviewer"),
      }),
    );
    expect(r).toMatchObject({ kind: "miss", missing: ["acme:security"] });
  });

  it("review: all configured types dispatched passes", () => {
    const r = evaluateDispatchGate(
      review({
        configuredReviewTypes: ["shipwright:code-reviewer", "acme:security"],
        telemetry: rows("shipwright:code-reviewer", "acme:security"),
      }),
    );
    expect(r.kind).toBe("pass");
  });

  it("verifier is reported for multi-reviewer runs but never causes a miss", () => {
    const base = review({
      configuredReviewTypes: ["shipwright:code-reviewer", "acme:security"],
      telemetry: rows("shipwright:code-reviewer", "acme:security"),
    });
    expect(evaluateDispatchGate(base)).toMatchObject({ kind: "pass", verifier: { ran: false } });
    const withV = evaluateDispatchGate({
      ...base,
      telemetry: [...base.telemetry, ...rows("shipwright:finding-verifier")],
    });
    expect(withV).toMatchObject({ kind: "pass", verifier: { ran: true } });
    expect(evaluateDispatchGate(review({ telemetry: rows("shipwright:code-reviewer") }))).toMatchObject({
      verifier: { ran: null },
    });
  });

  it("dev-task: implementation only is a miss naming the spec compliance agent", () => {
    const r = evaluateDispatchGate(dev({ telemetry: rows("general-purpose") }));
    expect(r).toMatchObject({ kind: "miss", missing: ["shipwright:spec-compliance-reviewer"] });
  });

  it("dev-task: honors configured implementation type; docs refresh not required", () => {
    const r = evaluateDispatchGate(
      dev({
        implementationType: "acme:builder",
        telemetry: rows("acme:builder", "shipwright:spec-compliance-reviewer"),
      }),
    );
    expect(r.kind).toBe("pass");
    expect(
      evaluateDispatchGate(dev({ telemetry: rows("shipwright:spec-compliance-reviewer") })),
    ).toMatchObject({ kind: "miss", missing: ["general-purpose"] });
  });

  it("a silent run that made progress is judged as work, not exempt", () => {
    const silent = ["[silent]"];
    expect(evaluateDispatchGate(review({ markers: silent, silentMadeProgress: true })).kind).toBe("miss");
    expect(
      evaluateDispatchGate(
        review({ markers: silent, silentMadeProgress: true, telemetry: rows("shipwright:code-reviewer") }),
      ).kind,
    ).toBe("pass");
    expect(
      evaluateDispatchGate(review({ markers: ["[silent]", "[skip-reason:x]"], silentMadeProgress: true })),
    ).toEqual({ kind: "exempt", reason: "silent" });
  });

  it("exempt on [silent] and skip-reason markers", () => {
    expect(evaluateDispatchGate(review({ markers: ["[silent]"] }))).toEqual({ kind: "exempt", reason: "silent" });
    expect(
      evaluateDispatchGate(dev({ markers: ["[skip-reason:dev-task:deferred:x]"] })),
    ).toEqual({ kind: "exempt", reason: "skip-reason:dev-task:deferred:x" });
  });

  it("exempt on staged / already-reviewed stops and blocked/failed tasks", () => {
    expect(evaluateDispatchGate(review({ stoppedAs: "staged" }))).toMatchObject({ kind: "exempt", reason: "staged" });
    expect(evaluateDispatchGate(review({ stoppedAs: "already-reviewed" }))).toMatchObject({ kind: "exempt" });
    expect(evaluateDispatchGate(dev({ taskOutcome: "blocked" }))).toMatchObject({ kind: "exempt", reason: "blocked" });
    expect(evaluateDispatchGate(dev({ taskOutcome: "failed" }))).toMatchObject({ kind: "exempt", reason: "failed" });
  });

  it("mode off computes nothing", () => {
    expect(evaluateDispatchGate(review({ mode: "off" }))).toEqual({ kind: "skipped" });
    expect(evaluateDispatchGate(dev({ mode: "off", markers: ["[silent]"] }))).toEqual({ kind: "skipped" });
  });
});

describe("parseReviewTypes", () => {
  it("single type", () => expect(parseReviewTypes("acme:a")).toEqual(["acme:a"]));
  it("comma list with @model suffixes stripped", () =>
    expect(parseReviewTypes("acme:a@opus, acme:b@haiku,acme:c")).toEqual(["acme:a", "acme:b", "acme:c"]));
  it("dedupes", () => expect(parseReviewTypes("a@x,a@y,b")).toEqual(["a", "b"]));
  it("caps at 5 entries", () =>
    expect(parseReviewTypes("a,b,c,d,e,f,g")).toEqual(["a", "b", "c", "d", "e"]));
  it("unset or empty falls back to the default reviewer", () => {
    expect(parseReviewTypes(undefined)).toEqual(["shipwright:code-reviewer"]);
    expect(parseReviewTypes(null)).toEqual(["shipwright:code-reviewer"]);
    expect(parseReviewTypes(" , ")).toEqual(["shipwright:code-reviewer"]);
  });
});
