import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { enableEventLoopLag } from "./event-loop-lag.ts";

function fake() {
  const gauges: { name: string; value: number }[] = [];
  return {
    gauges,
    client: {
      metrics: {
        gauge: (name: string, value: number) => {
          gauges.push({ name, value });
        },
      },
    },
  };
}

// Controllable clock: the timer callback fires on the fake interval, while
// `t` decides how much drift the sampler observes.
let t = 0;
const now = () => t;

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  t = 0;
});

describe("enableEventLoopLag", () => {
  it("emits event_loop_lag_ms each interval and warns once over threshold", () => {
    jest.useFakeTimers();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const f = fake();
    t = 0;
    const s = enableEventLoopLag(f.client, now, {
      intervalMs: 1000,
      warnMs: 500,
      env: {},
    });
    t = 1100; // 100ms drift, under threshold
    jest.advanceTimersByTime(1000);
    t = 1100 + 1000 + 800; // 800ms drift
    jest.advanceTimersByTime(1000);
    expect(f.gauges).toEqual([
      { name: "event_loop_lag_ms", value: 100 },
      { name: "event_loop_lag_ms", value: 800 },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    const log = JSON.parse(String(warn.mock.calls[0]?.[0]));
    expect(log).toEqual({
      event: "event_loop_lag",
      lagMs: 800,
      thresholdMs: 500,
    });
    s.stop();
  });

  it("stops sampling on stop()", () => {
    jest.useFakeTimers();
    const f = fake();
    const s = enableEventLoopLag(f.client, now, { intervalMs: 1000, env: {} });
    s.stop();
    t = 5000;
    jest.advanceTimersByTime(10_000);
    expect(f.gauges).toEqual([]);
  });

  it("reads env overrides and ignores invalid values", () => {
    jest.useFakeTimers();
    const f = fake();
    const s = enableEventLoopLag(f.client, now, {
      env: {
        SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_INTERVAL_MS: "200",
        SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_WARN_MS: "nope",
      },
    });
    t = 200;
    jest.advanceTimersByTime(200);
    expect(f.gauges.length).toBe(1);
    s.stop();

    const g = fake();
    const s2 = enableEventLoopLag(g.client, now, {
      env: { SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_INTERVAL_MS: "-5" },
    });
    t = 400;
    jest.advanceTimersByTime(200);
    expect(g.gauges.length).toBe(0); // fell back to 5000ms default
    s2.stop();
  });

  it("is a no-op without a Sentry client or metrics", () => {
    jest.useFakeTimers();
    expect(() => enableEventLoopLag(undefined).stop()).not.toThrow();
    expect(() => enableEventLoopLag({}).stop()).not.toThrow();
  });
});
