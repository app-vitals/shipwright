/**
 * Resolves what the local all-in-one image (local/Dockerfile) is built from:
 * the newest published Helm chart version, the git tag that chart was released
 * from, and the agent and chat images that chart pins.
 *
 * The image is versioned with the chart version, so there is deliberately no
 * version argument: the published chart index is the only source.
 *
 * Usage: bun scripts/local-image-resolve.ts
 * Prints `key=value` lines (version, chart_tag, agent_image, chat_image), the
 * format GitHub Actions reads from `$GITHUB_OUTPUT`.
 *
 * Env: SHIPWRIGHT_HELM_REPO_URL overrides the chart repository URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_HELM_REPO_URL = "https://app-vitals.github.io/shipwright";
const CHART_NAME = "shipwright";
const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const IMAGE_PART = /^[A-Za-z0-9][A-Za-z0-9._\-/:]*$/;

export type ResolvedLocalImage = {
  version: string;
  chartTag: string;
  agentImage: string;
  chatImage: string;
};

function compareVersions(a: string, b: string): number {
  const pa = STABLE_VERSION.exec(a);
  const pb = STABLE_VERSION.exec(b);
  if (!pa || !pb) throw new Error(`not a stable version: ${pa ? b : a}`);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Highest stable MAJOR.MINOR.PATCH version of the chart in a Helm index.yaml. */
export function latestChartVersion(indexYaml: string): string {
  const index = Bun.YAML.parse(indexYaml) as {
    entries?: Record<string, Array<{ version?: unknown }> | undefined>;
  } | null;
  const entries = index?.entries?.[CHART_NAME];
  if (!Array.isArray(entries)) {
    throw new Error(`chart index has no "${CHART_NAME}" entries`);
  }
  const versions = entries
    .map((entry) => entry?.version)
    .filter(
      (version): version is string =>
        typeof version === "string" && STABLE_VERSION.test(version),
    );
  if (versions.length === 0) {
    throw new Error(`chart index has no stable "${CHART_NAME}" version`);
  }
  return versions.sort(compareVersions)[versions.length - 1] as string;
}

function imageRef(values: unknown, key: string): string {
  const image = (values as Record<string, { image?: unknown } | undefined>)?.[
    key
  ]?.image as { repository?: unknown; tag?: unknown } | undefined;
  const { repository, tag } = image ?? {};
  if (typeof repository !== "string" || typeof tag !== "string") {
    throw new Error(`chart values have no ${key}.image.repository/tag`);
  }
  if (!IMAGE_PART.test(repository) || !IMAGE_PART.test(tag)) {
    throw new Error(`chart values have an unusable ${key}.image reference`);
  }
  return `${repository}:${tag}`;
}

/** The agent and chat image references a chart's values.yaml pins. */
export function pinnedImages(valuesYaml: string): {
  agentImage: string;
  chatImage: string;
} {
  const values = Bun.YAML.parse(valuesYaml);
  return {
    agentImage: imageRef(values, "agent"),
    chatImage: imageRef(values, "chat"),
  };
}

export function chartTag(version: string): string {
  return `chart-${version}`;
}

export function formatOutputs(resolved: ResolvedLocalImage): string {
  return [
    `version=${resolved.version}`,
    `chart_tag=${resolved.chartTag}`,
    `agent_image=${resolved.agentImage}`,
    `chat_image=${resolved.chatImage}`,
  ].join("\n");
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`);
  }
  return response;
}

async function chartValuesYaml(repoUrl: string, version: string) {
  const dir = mkdtempSync(join(tmpdir(), "local-image-chart-"));
  try {
    const archive = join(dir, "chart.tgz");
    const response = await fetchOk(`${repoUrl}/${CHART_NAME}-${version}.tgz`);
    writeFileSync(archive, new Uint8Array(await response.arrayBuffer()));
    const tar = Bun.spawnSync([
      "tar",
      "-xzOf",
      archive,
      `${CHART_NAME}/values.yaml`,
    ]);
    if (tar.exitCode !== 0) {
      throw new Error(
        `could not read values.yaml from the chart: ${tar.stderr}`,
      );
    }
    return tar.stdout.toString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const repoUrl = (
    process.env.SHIPWRIGHT_HELM_REPO_URL || DEFAULT_HELM_REPO_URL
  ).replace(/\/+$/, "");
  try {
    const index = await (await fetchOk(`${repoUrl}/index.yaml`)).text();
    const version = latestChartVersion(index);
    const images = pinnedImages(await chartValuesYaml(repoUrl, version));
    console.log(
      formatOutputs({ version, chartTag: chartTag(version), ...images }),
    );
  } catch (error) {
    console.error(
      `local-image-resolve: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
