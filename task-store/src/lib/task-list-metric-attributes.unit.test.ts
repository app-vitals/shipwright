import { describe, expect, it } from "bun:test";
import { taskListMetricAttributes } from "./task-list-metric-attributes.ts";

function attrs(...args: [query: string, agentId?: string | null]) {
  const query = args[0];
  // An explicit `undefined` means "not authenticated", so no default param.
  const agentId = args.length > 1 ? args[1] : null;
  const queries: Record<string, string[]> = {};
  for (const [k, v] of new URLSearchParams(query)) {
    queries[k] = [...(queries[k] ?? []), v];
  }
  return taskListMetricAttributes(agentId, queries);
}

describe("taskListMetricAttributes", () => {
  it("maps the caller from the agent id", () => {
    expect(attrs("", null).caller_type).toBe("admin");
    expect(attrs("", undefined).caller_type).toBe("anonymous");
    expect(attrs("", "a-1")).toMatchObject({
      caller_type: "agent",
      agent_id: "a-1",
    });
  });

  it("bounds the limit attribute", () => {
    expect(attrs("").limit).toBe("unset");
    expect(attrs("limit=abc").limit).toBe("unset");
    expect(attrs("limit=0").limit).toBe("unset");
    expect(attrs("limit=-4").limit).toBe("invalid");
    expect(attrs("limit=1000").limit).toBe("1000");
    expect(attrs("limit=999999").limit).toBe(">1000");
  });

  it("lists only filter parameters, not paging or shape parameters", () => {
    expect(attrs("limit=1&cursor=x&sort=asc&fields=id").filters).toBe("none");
    expect(attrs("state=open&hitl=true&bogus=1").filters).toBe("hitl,state");
  });
});
