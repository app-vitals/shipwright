import { describe, expect, test } from "bun:test";
import type { RunTelemetry } from "@app-vitals/agent-runtime/run-telemetry";
import {
  createAgentConfigFetcher,
  createGateRecorder,
  type GateRequestBody,
  type GateRun,
  type GateTarget,
  resolveGateMode,
} from "./dispatch-gate-recorder.ts";

const telemetry = (...types: string[]): RunTelemetry => ({
  turns: 1,
  toolCalls: 1,
  skillUsage: types.map((name) => ({
    kind: "agent" as const,
    name,
    invocations: 1,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    invokeContextDelta: null,
  })),
});

const reviewRun = (over: Partial<GateRun> = {}): GateRun => ({
  phase: "review",
  itemType: "pr",
  recordId: "pr-rec-1",
  telemetry: telemetry(),
  markers: [],
  ...over,
});

function harness(opts: {
  mode?: string;
  config?: () => Promise<{
    phaseMethodology?: Record<string, string | null>;
  } | null>;
  postGate?: () => Promise<void>;
}) {
  const posts: { target: GateTarget; body: GateRequestBody }[] = [];
  let configFetches = 0;
  const record = createGateRecorder({
    getMode: () => opts.mode,
    fetchConfig: async () => {
      configFetches += 1;
      return opts.config ? opts.config() : { phaseMethodology: {} };
    },
    postGate: async (target, body) => {
      await opts.postGate?.();
      posts.push({ target, body });
    },
  });
  return { record, posts, fetches: () => configFetches };
}

describe("resolveGateMode", () => {
  test("defaults to report; unknown falls back to report", () => {
    expect(resolveGateMode(undefined)).toBe("report");
    expect(resolveGateMode("")).toBe("report");
    expect(resolveGateMode("bogus")).toBe("report");
    expect(resolveGateMode("off")).toBe("off");
    expect(resolveGateMode(" REPORT ")).toBe("report");
    expect(resolveGateMode("enforce")).toBe("enforce");
  });
});

describe("gate recorder", () => {
  test("off: no config fetch, no evaluation, no POST", async () => {
    const h = harness({ mode: "off" });
    await h.record(reviewRun());
    await h.record(reviewRun({ phase: "dev-task", itemType: "task" }));
    expect(h.fetches()).toBe(0);
    expect(h.posts).toEqual([]);
  });

  test("report: a review miss POSTs to the PR record with mode report", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun());
    expect(h.posts).toEqual([
      {
        target: { kind: "pr", id: "pr-rec-1" },
        body: {
          phase: "review",
          outcome: "miss",
          missing: ["shipwright:code-reviewer"],
          mode: "report",
        },
      },
    ]);
  });

  test("report: a silent run that made progress is judged, not exempt", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun({ markers: ["[silent]"], madeProgress: true }));
    expect(h.posts[0]?.body.outcome).toBe("miss");
    const h2 = harness({ mode: "report" });
    await h2.record(
      reviewRun({
        markers: ["[silent]"],
        madeProgress: true,
        telemetry: telemetry("shipwright:code-reviewer"),
      }),
    );
    expect(h2.posts[0]?.body.outcome).toBe("pass");
  });

  test("enforce: a silent run that made progress stays exempt", async () => {
    const h = harness({ mode: "enforce" });
    await h.record(reviewRun({ markers: ["[silent]"], madeProgress: true }));
    expect(h.posts[0]?.body.outcome).toBe("exempt");
  });

  test("a run id on the run is carried into the posted body", async () => {
    const h = harness({ mode: "report" });
    await h.record({ ...reviewRun(), runId: "run-42" });
    expect(h.posts[0]?.body.runId).toBe("run-42");
  });

  test("no run id leaves the body without runId", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun());
    expect(h.posts[0]?.body).not.toHaveProperty("runId");
  });

  test("enforce posts mode enforce", async () => {
    const h = harness({ mode: "enforce" });
    await h.record(reviewRun());
    expect(h.posts[0]?.body.mode).toBe("enforce");
  });

  test("configured reviewers come from phaseMethodology.review", async () => {
    const h = harness({
      config: async () => ({
        phaseMethodology: {
          review: "acme:security-reviewer@opus, shipwright:code-reviewer",
        },
      }),
    });
    await h.record(
      reviewRun({ telemetry: telemetry("shipwright:code-reviewer") }),
    );
    expect(h.posts[0]?.body).toMatchObject({
      outcome: "miss",
      missing: ["acme:security-reviewer"],
    });
  });

  test("dev-task implementation type comes from phaseMethodology.dev-task and posts to the task", async () => {
    const h = harness({
      config: async () => ({ phaseMethodology: { "dev-task": "custom:impl" } }),
    });
    await h.record({
      phase: "dev-task",
      itemType: "task",
      recordId: "T-1",
      telemetry: telemetry(
        "general-purpose",
        "shipwright:spec-compliance-reviewer",
      ),
      markers: [],
    });
    expect(h.posts[0]?.target).toEqual({ kind: "task", id: "T-1" });
    expect(h.posts[0]?.body).toMatchObject({
      outcome: "miss",
      missing: ["custom:impl"],
    });
  });

  test("config fetch failure falls back to code-reviewer and still records", async () => {
    const h = harness({
      config: async () => {
        throw new Error("boom");
      },
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await h.record(
        reviewRun({ telemetry: telemetry("shipwright:code-reviewer") }),
      );
    } finally {
      console.warn = warn;
    }
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.body.outcome).toBe("pass");
  });

  test("config fetch failure on a miss names shipwright:code-reviewer", async () => {
    const h = harness({
      config: async () => {
        throw new Error("boom");
      },
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await h.record(reviewRun());
    } finally {
      console.warn = warn;
    }
    expect(h.posts[0]?.body.missing).toEqual(["shipwright:code-reviewer"]);
  });

  test("exempt markers record an exempt outcome with the reason", async () => {
    const h = harness({});
    await h.record(reviewRun({ markers: ["[silent]"] }));
    expect(h.posts[0]?.body).toEqual({
      phase: "review",
      outcome: "exempt",
      missing: [],
      mode: "report",
      reason: "silent",
    });
  });

  test("never throws when the POST fails", async () => {
    const h = harness({
      postGate: async () => {
        throw new Error("500");
      },
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await h.record(reviewRun());
    } finally {
      console.warn = warn;
    }
    expect(h.posts).toEqual([]);
  });

  test("missing telemetry records nothing; other phases are ignored", async () => {
    const h = harness({});
    const warn = console.warn;
    console.warn = () => {};
    try {
      await h.record(reviewRun({ telemetry: undefined }));
    } finally {
      console.warn = warn;
    }
    await h.record(reviewRun({ phase: "patch" }));
    expect(h.posts).toEqual([]);
  });
});

describe("gate recorder stated reasons (adherence-reasons-6.2)", () => {
  const MSG = "done\n[missed-step:shipwright:code-reviewer] ran out of time";

  test("a miss with a tagged line carries statedReasons", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun({ message: MSG }));
    expect(h.posts[0]?.body.statedReasons).toEqual([
      { step: "shipwright:code-reviewer", reason: "ran out of time" },
    ]);
  });

  test("a dev-task retry run ending with a reason line is self-reported", async () => {
    const h = harness({ mode: "report" });
    await h.record({
      phase: "dev-task",
      itemType: "task",
      recordId: "T-1",
      telemetry: telemetry("general-purpose"),
      markers: [],
      message:
        "[gate-retry] done\n[missed-step:shipwright:spec-compliance-reviewer] agent tool unavailable",
    });
    expect(h.posts[0]?.target).toEqual({ kind: "task", id: "T-1" });
    expect(h.posts[0]?.body.statedReasons).toEqual([
      {
        step: "shipwright:spec-compliance-reviewer",
        reason: "agent tool unavailable",
      },
    ]);
  });

  test("a malformed line is ignored and the miss is still written", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun({ message: "[missed-step:] \n[missed-step:x]" }));
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.body.outcome).toBe("miss");
    expect(h.posts[0]?.body).not.toHaveProperty("statedReasons");
  });

  test("a miss with no line is written with no statedReasons", async () => {
    const h = harness({ mode: "report" });
    await h.record(reviewRun({ message: "all good" }));
    expect(h.posts[0]?.body).not.toHaveProperty("statedReasons");
  });

  test("outcome and missing are identical with and without the line", async () => {
    const a = harness({ mode: "report" });
    const b = harness({ mode: "report" });
    await a.record(reviewRun({ message: MSG }));
    await b.record(reviewRun());
    const { statedReasons: _s, ...withReasons } = a.posts[0]?.body ?? {};
    expect(withReasons).toEqual(b.posts[0]?.body ?? {});
  });

  test("pass and exempt never carry statedReasons", async () => {
    const pass = harness({ mode: "report" });
    await pass.record(
      reviewRun({
        message: MSG,
        telemetry: telemetry("shipwright:code-reviewer"),
      }),
    );
    expect(pass.posts[0]?.body.outcome).toBe("pass");
    expect(pass.posts[0]?.body).not.toHaveProperty("statedReasons");
    const ex = harness({ mode: "report" });
    await ex.record(reviewRun({ message: MSG, markers: ["[silent]"] }));
    expect(ex.posts[0]?.body.outcome).toBe("exempt");
    expect(ex.posts[0]?.body).not.toHaveProperty("statedReasons");
  });

  test("a parser failure still posts the gate record without reasons", async () => {
    const h = harness({ mode: "report" });
    // A message whose property access throws makes the guard path observable.
    const message = {
      get length(): number {
        throw new Error("boom");
      },
    } as unknown as string;
    await h.record(reviewRun({ message }));
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.body).not.toHaveProperty("statedReasons");
  });
});

describe("createAgentConfigFetcher", () => {
  test("GETs /agents/:id/config with the bearer key", async () => {
    const calls: { url: string; auth: string | undefined }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: (init?.headers as Record<string, string>)?.Authorization,
      });
      return Response.json({ phaseMethodology: { review: "a:b" } });
    }) as unknown as typeof fetch;
    const cfg = await createAgentConfigFetcher({
      apiUrl: "http://api",
      agentId: "ag1",
      apiKey: "k",
      fetchFn,
    })();
    expect(calls).toEqual([
      { url: "http://api/agents/ag1/config", auth: "Bearer k" },
    ]);
    expect(cfg?.phaseMethodology?.review).toBe("a:b");
  });

  test("throws on a non-ok response", async () => {
    const fetchFn = (async () =>
      new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(
      createAgentConfigFetcher({
        apiUrl: "http://api",
        agentId: "a",
        apiKey: "k",
        fetchFn,
      })(),
    ).rejects.toThrow("500");
  });
});

describe("gate recorder enforce reaction", () => {
  function reactionHarness(mode: string) {
    const reacted: unknown[] = [];
    const gated = { repo: "acme/x", prNumber: 7, gateMissCount: 1 };
    const record = createGateRecorder({
      getMode: () => mode,
      fetchConfig: async () => ({ phaseMethodology: {} }),
      postGate: async () => gated,
      reaction: {
        async react(miss) {
          reacted.push(miss);
        },
        takeRetryPrompt: () => undefined,
      },
    });
    return { record, reacted, gated };
  }

  test("a miss in report mode does not react", async () => {
    const h = reactionHarness("report");
    await h.record(reviewRun());
    expect(h.reacted).toEqual([]);
  });

  test("a pass in enforce mode does not react", async () => {
    const h = reactionHarness("enforce");
    await h.record(
      reviewRun({ telemetry: telemetry("shipwright:code-reviewer") }),
    );
    expect(h.reacted).toEqual([]);
  });

  test("a miss in enforce mode reacts once with the returned record", async () => {
    const h = reactionHarness("enforce");
    await h.record(reviewRun());
    expect(h.reacted).toEqual([
      {
        phase: "review",
        recordId: "pr-rec-1",
        missing: ["shipwright:code-reviewer"],
        record: h.gated,
      },
    ]);
  });
});

describe("gate recorder steps ran (one-shot-evidence 5.1)", () => {
  const MSG =
    "done\n[step-ran:9.5] no unaddressed findings ghp_abcdefghijklmnop";

  test("a pass carries stepsRan, scrubbed", async () => {
    const h = harness({ mode: "report" });
    await h.record(
      reviewRun({
        message: MSG,
        telemetry: telemetry("shipwright:code-reviewer"),
      }),
    );
    expect(h.posts[0]?.body.outcome).toBe("pass");
    const ran = h.posts[0]?.body.stepsRan;
    expect(ran).toHaveLength(1);
    expect(ran?.[0]?.step).toBe("9.5");
    expect(ran?.[0]?.result).not.toContain("ghp_abcdefghijklmnop");
  });

  test("a miss carries stepsRan alongside statedReasons", async () => {
    const h = harness({ mode: "report" });
    await h.record(
      reviewRun({
        message: "[missed-step:7] no time\n[step-ran:9.5] clean",
      }),
    );
    expect(h.posts[0]?.body.outcome).toBe("miss");
    expect(h.posts[0]?.body.stepsRan).toEqual([
      { step: "9.5", result: "clean" },
    ]);
    expect(h.posts[0]?.body.statedReasons).toHaveLength(1);
  });

  test("no line, or an exempt run, writes no stepsRan", async () => {
    const a = harness({ mode: "report" });
    await a.record(reviewRun({ message: "all good" }));
    expect(a.posts[0]?.body).not.toHaveProperty("stepsRan");
    const ex = harness({ mode: "report" });
    await ex.record(reviewRun({ message: MSG, markers: ["[silent]"] }));
    expect(ex.posts[0]?.body.outcome).toBe("exempt");
    expect(ex.posts[0]?.body).not.toHaveProperty("stepsRan");
  });
});
