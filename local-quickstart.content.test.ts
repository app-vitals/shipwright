/**
 * Content guard for the one-prompt local trial, which replaced the Minikube path.
 *
 * The prompt a newcomer pastes into Claude Code is repeated in the README,
 * docs/local-image.md and the site's Getting Started page. Its source of truth
 * is LOCAL_TRY_PROMPT_LINES in site/src/consts.ts (the home page renders that
 * constant directly). A copy that drifts would send newcomers a stale command,
 * and no other test layer reads static markdown, so this test pins every copy
 * to the constant and pins the safety properties of the prompt itself.
 *
 * It also keeps the local image ahead of every other install path in the
 * README, and keeps the removed Minikube path (tasks, script, values files and
 * walkthroughs) from coming back.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LOCAL_TRY_PROMPT, LOCAL_TRY_PROMPT_LINES } from "./site/src/consts.ts";

const ROOT = resolve(import.meta.dir);
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const PROMPT_BLOCK = `\`\`\`text\n${LOCAL_TRY_PROMPT}\n\`\`\``;

describe("the local-trial prompt", () => {
  it("is repeated verbatim wherever a newcomer is told to paste it", () => {
    for (const path of [
      "README.md",
      "docs/local-image.md",
      "site/src/content/docs/getting-started.mdx",
    ]) {
      expect({ path, hasPrompt: read(path).includes(PROMPT_BLOCK) }).toEqual({
        path,
        hasPrompt: true,
      });
    }
  });

  it("publishes every port on the loopback interface only", () => {
    const ports = LOCAL_TRY_PROMPT.match(/-p \S+/g) ?? [];
    expect(ports).toEqual([
      "-p 127.0.0.1:3001:3001",
      "-p 127.0.0.1:3460:3460",
      "-p 127.0.0.1:3002:3002",
      "-p 127.0.0.1:3003:3003",
    ]);
  });

  it("pins the platform, so Docker accepts the amd64 image on Apple Silicon", () => {
    expect(LOCAL_TRY_PROMPT).toContain("--platform linux/amd64");
  });

  it("runs the published image on a named volume", () => {
    expect(LOCAL_TRY_PROMPT).toContain(
      "ghcr.io/app-vitals/shipwright-local:latest",
    );
    expect(LOCAL_TRY_PROMPT).toContain("-v shipwright-local-data:/data");
  });

  it("pulls on every run, so a cached :latest never pins an old version", () => {
    expect(LOCAL_TRY_PROMPT).toContain("--pull always");
  });

  it("waits for the admin service, then opens the dev login", () => {
    const ready = LOCAL_TRY_PROMPT.indexOf(
      "http://localhost:3001/health/ready",
    );
    const login = LOCAL_TRY_PROMPT.indexOf(
      "Open http://localhost:3001/admin/dev-login",
    );
    expect(ready).toBeGreaterThan(-1);
    expect(login).toBeGreaterThan(ready);
  });

  it("says authentication is off and keeps credentials out of the conversation", () => {
    expect(LOCAL_TRY_PROMPT).toContain("Authentication is off");
    expect(LOCAL_TRY_PROMPT).toMatch(/Never ask me to paste a key/);
  });

  it("does not let the assistant install Docker by itself", () => {
    expect(LOCAL_TRY_PROMPT).toContain("Do not install it for me.");
  });

  it("stays narrow enough to read in a code block", () => {
    for (const line of LOCAL_TRY_PROMPT_LINES) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("README.md leads with the local trial", () => {
  const readme = read("README.md");
  const tryIt = readme.indexOf("## Try it in one prompt");

  it("has the section ahead of every other install path", () => {
    expect(tryIt).toBeGreaterThan(-1);
    for (const later of ["## Install", "## Quickstart", "helm repo add"]) {
      expect(readme.indexOf(later)).toBeGreaterThan(tryIt);
    }
  });

  it("says the trial is local only and links the guide", () => {
    const section = readme.slice(tryIt, readme.indexOf("\n## ", tryIt + 1));
    expect(section).toMatch(/Local trial only/);
    expect(section).toContain("127.0.0.1");
    expect(section).toContain("(./docs/local-image.md)");
  });

  it("points people without a cluster at the local trial", () => {
    expect(readme).toMatch(/\*\*No Kubernetes cluster\?\*\*/);
    expect(readme).toContain("(#try-it-in-one-prompt)");
  });
});

describe("README.md tells a newcomer which path to take", () => {
  const readme = read("README.md");
  const start = readme.indexOf("### Which path is for me?");
  const chooser = readme.slice(start, readme.indexOf("\n**Coming from", start));

  /** GitHub's heading-to-anchor rule, for the plain headings this README uses. */
  const anchorOf = (heading: string) =>
    heading
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, "")
      .trim()
      .replace(/ /g, "-");
  const anchors = new Set(
    (readme.match(/^#{2,3} .*$/gm) ?? []).map((h) =>
      anchorOf(h.replace(/^#+ /, "")),
    ),
  );

  it("has the chooser inside the one-prompt section, before any other path", () => {
    expect(start).toBeGreaterThan(readme.indexOf("## Try it in one prompt"));
    expect(start).toBeLessThan(readme.indexOf("## Install the plugin"));
  });

  it("offers the four paths, with the Docker trial first", () => {
    const rows = chooser.split("\n").filter((l) => l.startsWith("| **"));
    expect(rows.length).toBe(4);
    expect(rows[0]).toContain("(#try-it-in-one-prompt)");
    expect(rows[1]).toContain("(#install-the-plugin)");
    expect(rows[1]).toContain("(#quickstart)");
    expect(rows[2]).toContain("(#deploy-to-kubernetes)");
    expect(rows[3]).toContain(
      "(#optional-metrics-dashboard-and-full-dev-stack)",
    );
  });

  it("links only to headings that exist", () => {
    const links = [...chooser.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect({ link, exists: anchors.has(link as string) }).toEqual({
        link,
        exists: true,
      });
    }
  });

  it("gives the plugin and Kubernetes paths their own headings", () => {
    const plugin = readme.indexOf("## Install the plugin");
    const k8s = readme.indexOf("## Deploy to Kubernetes");
    expect(plugin).toBeGreaterThan(-1);
    expect(k8s).toBeGreaterThan(plugin);
    expect(readme.slice(plugin, k8s)).not.toContain("helm ");
    expect(readme.slice(k8s, readme.indexOf("\n## ", k8s + 1))).toContain(
      "helm repo add shipwright",
    );
  });
});

describe("the Minikube path stays removed", () => {
  it("has no `task minikube:*` tasks", () => {
    const taskfile = Bun.YAML.parse(read("Taskfile.yml")) as {
      tasks: Record<string, unknown>;
    };
    const names = Object.keys(taskfile.tasks).filter((n) =>
      /minikube/i.test(n),
    );
    expect(names).toEqual([]);
  });

  it("has no Minikube script or values files", () => {
    const leftovers = [
      ...new Bun.Glob("scripts/*minikube*").scanSync(ROOT),
      ...new Bun.Glob("charts/shipwright/**/*minikube*").scanSync(ROOT),
    ];
    expect(leftovers).toEqual([]);
  });

  it("is not offered as a target anywhere a newcomer reads", () => {
    for (const path of [
      "README.md",
      "charts/shipwright/README.md",
      "charts/shipwright/values.yaml",
      "charts/shipwright/templates/NOTES.txt",
      "docs/deploy-kubernetes.md",
      "docs/local-image.md",
      "site/src/content/docs/deploying-to-cloud.mdx",
      "site/src/content/docs/getting-started.mdx",
      "site/src/content/docs/running-locally.mdx",
      "site/src/pages/index.astro",
      "site/src/pages/compare.astro",
    ]) {
      expect({ path, mentions: /minikube/i.test(read(path)) }).toEqual({
        path,
        mentions: false,
      });
    }
  });

  it("the provider guide says where the Minikube path went", () => {
    const guide = read("docs/deploy-kubernetes-providers.md");
    expect(guide).not.toMatch(/^## Minikube/m);
    const note = guide.slice(
      guide.indexOf("## No cluster? Use the local image"),
    );
    expect(note.slice(0, 500)).toContain("(./local-image.md)");
  });

  it("no doc links to an anchor in the removed section", () => {
    const docs = [...new Bun.Glob("docs/*.md").scanSync(ROOT)].sort();
    expect(docs.length).toBeGreaterThan(0);
    for (const path of docs) {
      expect({ path, dead: /#minikube-local/.test(read(path)) }).toEqual({
        path,
        dead: false,
      });
    }
  });
});

describe("site docs point newcomers at the Docker image", () => {
  it("Getting Started needs Docker, not a clone or a task runner", () => {
    const page = read("site/src/content/docs/getting-started.mdx");
    const prereq = page.slice(
      page.indexOf("## Prerequisites"),
      page.indexOf("## The one-prompt setup"),
    );
    expect(prereq).toMatch(/\*\*Docker\*\*/);
    expect(prereq).not.toMatch(/go-task|\*\*Bun\*\*|\*\*git\*\*/);
  });

  it("Running Locally sends first-time visitors to Getting Started", () => {
    const page = read("site/src/content/docs/running-locally.mdx");
    const firstOption = page.indexOf("## Option A");
    const pointer = page.indexOf("(/docs/getting-started)");
    expect(pointer).toBeGreaterThan(-1);
    expect(pointer).toBeLessThan(firstOption);
  });

  it("maps Getting Started to the local-image guide for freshness checks", () => {
    const map = JSON.parse(read("site/docs-source-map.json")) as Record<
      string,
      string[]
    >;
    expect(map["getting-started.mdx"]).toContain("docs/local-image.md");
  });
});
