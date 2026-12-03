import { describe, expect, it } from "bun:test";
import {
  chartTag,
  formatOutputs,
  latestChartVersion,
  pinnedImages,
} from "./local-image-resolve";

const index = (versions: string[], name = "shipwright") =>
  [
    "apiVersion: v1",
    "entries:",
    `  ${name}:`,
    ...versions.map((v) => `    - name: ${name}\n      version: ${v}`),
  ].join("\n");

describe("latestChartVersion", () => {
  it("picks the highest version numerically, not lexically", () => {
    expect(latestChartVersion(index(["1.2.9", "1.2.100", "1.2.10"]))).toBe(
      "1.2.100",
    );
  });

  it("compares minor and major before patch", () => {
    expect(latestChartVersion(index(["1.9.50", "1.10.0", "0.99.99"]))).toBe(
      "1.10.0",
    );
  });

  it("ignores pre-release and malformed versions", () => {
    expect(
      latestChartVersion(index(["2.0.0-rc.1", "1.4.2", "latest", "v9.9.9"])),
    ).toBe("1.4.2");
  });

  it("ignores other charts in the same index", () => {
    const yaml = `${index(["1.0.1"])}\n  other-chart:\n    - name: other-chart\n      version: 9.9.9`;
    expect(latestChartVersion(yaml)).toBe("1.0.1");
  });

  it("fails when the chart is missing", () => {
    expect(() => latestChartVersion(index(["1.0.0"], "other-chart"))).toThrow(
      /no "shipwright" entries/,
    );
    expect(() => latestChartVersion("")).toThrow(/no "shipwright" entries/);
  });

  it("fails when no stable version is published", () => {
    expect(() => latestChartVersion(index(["1.0.0-beta.1"]))).toThrow(
      /no stable/,
    );
  });
});

describe("pinnedImages", () => {
  const values = [
    "admin:",
    "  image:",
    "    repository: registry.example/acme/admin",
    "    tag: admin-v1.0.0",
    "agent:",
    "  image:",
    "    repository: registry.example/acme/agent",
    "    tag: agent-v2.3.4",
    "chat:",
    "  image:",
    "    repository: registry.example/acme/chat",
    '    tag: "5.6.7"',
  ].join("\n");

  it("returns the agent and chat references", () => {
    expect(pinnedImages(values)).toEqual({
      agentImage: "registry.example/acme/agent:agent-v2.3.4",
      chatImage: "registry.example/acme/chat:5.6.7",
    });
  });

  it("fails when an image is not pinned", () => {
    expect(() =>
      pinnedImages("agent:\n  image:\n    repository: a/b\n    tag: t\n"),
    ).toThrow(/no chat\.image/);
    expect(() =>
      pinnedImages(
        "agent:\n  image:\n    repository: a/b\nchat:\n  image:\n    repository: a/c\n    tag: t\n",
      ),
    ).toThrow(/no agent\.image/);
  });

  it("rejects a reference that is not a plain image name", () => {
    expect(() =>
      pinnedImages(
        'agent:\n  image:\n    repository: a/b\n    tag: "t; rm -rf /"\nchat:\n  image:\n    repository: a/c\n    tag: t\n',
      ),
    ).toThrow(/unusable agent\.image/);
  });
});

describe("outputs", () => {
  it("names the tag the chart was released from", () => {
    expect(chartTag("1.2.3")).toBe("chart-1.2.3");
  });

  it("formats one key=value per line", () => {
    expect(
      formatOutputs({
        version: "1.2.3",
        chartTag: "chart-1.2.3",
        agentImage: "a/b:c",
        chatImage: "d/e:f",
      }),
    ).toBe(
      "version=1.2.3\nchart_tag=chart-1.2.3\nagent_image=a/b:c\nchat_image=d/e:f",
    );
  });
});
