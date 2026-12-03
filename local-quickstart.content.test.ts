/**
 * Content guard for the one-prompt local trial and the Minikube deprecation.
 *
 * The prompt a newcomer pastes into Claude Code is repeated in the README,
 * docs/local-image.md and the site's Getting Started page. Its source of truth
 * is LOCAL_TRY_PROMPT_LINES in site/src/consts.ts (the home page renders that
 * constant directly). A copy that drifts would send newcomers a stale command,
 * and no other test layer reads static markdown, so this test pins every copy
 * to the constant and pins the safety properties of the prompt itself.
 *
 * It also keeps the local image ahead of every other install path in the
 * README, and keeps the Minikube path marked deprecated wherever it is offered.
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

  it("marks Minikube deprecated and points at the local trial instead", () => {
    expect(readme).toMatch(/Minikube path[^\n]*\*\*deprecated\*\*/);
    expect(readme).toContain("(#try-it-in-one-prompt)");
  });
});

describe("Minikube is marked deprecated wherever it is offered", () => {
  it("in every `task minikube:*` description", () => {
    const taskfile = Bun.YAML.parse(read("Taskfile.yml")) as {
      tasks: Record<string, { desc?: string }>;
    };
    const names = Object.keys(taskfile.tasks).filter((n) =>
      n.startsWith("minikube:"),
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect({ name, desc: taskfile.tasks[name]?.desc ?? "" }).toEqual({
        name,
        desc: expect.stringMatching(/^DEPRECATED/),
      });
    }
  });

  it("in the Minikube section of each guide", () => {
    const sections: [string, string][] = [
      ["docs/deploy-kubernetes-providers.md", "## Minikube (local)"],
      ["charts/shipwright/README.md", "## Full local stack on Minikube"],
      [
        "site/src/content/docs/deploying-to-cloud.mdx",
        "## Minikube (local) — deprecated",
      ],
    ];
    for (const [path, heading] of sections) {
      const text = read(path);
      const start = text.indexOf(heading);
      expect({ path, found: start > -1 }).toEqual({ path, found: true });
      const lead = text.slice(start, start + 600);
      expect(lead).toMatch(/\*\*Deprecated/);
      expect(lead).toMatch(/Docker image/);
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
