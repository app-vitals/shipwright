import { describe, expect, it } from "bun:test";
import { parseVersionInfo } from "./admin-ui-version.ts";

describe("parseVersionInfo", () => {
  it("parses chart and images", () => {
    expect(
      parseVersionInfo(
        JSON.stringify({
          chart: "1.2.3",
          images: { agent: "a1", admin: "b2" },
        }),
      ),
    ).toEqual({
      chart: "1.2.3",
      images: [
        { name: "agent", tag: "a1" },
        { name: "admin", tag: "b2" },
      ],
      agentTypes: [],
    });
  });

  it("parses agentTypes nested under images", () => {
    expect(
      parseVersionInfo(
        JSON.stringify({
          chart: "1.0.0",
          images: { agent: "a1", agentTypes: { coding: "c9" } },
        }),
      ),
    ).toEqual({
      chart: "1.0.0",
      images: [{ name: "agent", tag: "a1" }],
      agentTypes: [{ type: "coding", tag: "c9" }],
    });
  });

  it("returns null when unset or empty", () => {
    expect(parseVersionInfo(undefined)).toBeNull();
    expect(parseVersionInfo("")).toBeNull();
  });

  it("returns null when malformed", () => {
    for (const raw of [
      "{not json",
      "null",
      "[]",
      '"x"',
      "{}",
      '{"chart":1,"images":{}}',
      '{"chart":"1"}',
      '{"chart":"1","images":{"a":5}}',
      '{"chart":"1","images":{"agentTypes":{"c":5}}}',
      '{"chart":"1","images":{"agentTypes":"x"}}',
    ]) {
      expect(parseVersionInfo(raw)).toBeNull();
    }
  });
});
