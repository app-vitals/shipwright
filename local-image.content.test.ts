/**
 * Content guard for the local all-in-one image: .github/workflows/local-image.yml,
 * local/Dockerfile and local/entrypoint.sh.
 *
 * The workflow must stay manual and take no version (the image is versioned
 * with the published chart), must smoke-test before it pushes, and must not
 * rebuild a version that is already published. The image runs with
 * authentication off, so the guards on the Dockerfile and entrypoint keep that
 * loud and keep the build reproducible.
 *
 * Lives at the repo root (not under .github/) because `bun test` never walks
 * dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
};
type Workflow = {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, { permissions?: Record<string, string>; steps: Step[] }>;
};

const workflowText = read(".github/workflows/local-image.yml");
const wf = Bun.YAML.parse(workflowText) as Workflow;
const job = wf.jobs.publish as Workflow["jobs"][string];
const steps = job.steps;
const idx = (pred: (s: Step) => boolean, what: string): number => {
  const i = steps.findIndex(pred);
  if (i < 0) throw new Error(`no step found: ${what}`);
  return i;
};
const named = (re: RegExp) => (s: Step) => re.test(s.name ?? "");

describe("local-image workflow", () => {
  it("is triggered manually and by nothing else", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
  });

  it("takes no inputs: the version comes from the published chart", () => {
    const dispatch = wf.on.workflow_dispatch as { inputs?: unknown } | null;
    expect(dispatch?.inputs).toBeUndefined();
    expect(workflowText).not.toContain("github.event.inputs");
    expect(workflowText).not.toMatch(/\$\{\{\s*inputs\./);
  });

  it("resolves the version with the resolver script", () => {
    const resolveStep = steps[
      idx((s) => s.id === "resolve", "resolve")
    ] as Step;
    expect(resolveStep.run).toContain("bun scripts/local-image-resolve.ts");
    expect(resolveStep.run).toContain("$GITHUB_OUTPUT");
  });

  it("grants package write only on the job", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read", packages: "write" });
  });

  it("pins every action to a commit SHA", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
  });

  it("does nothing more once the version is already published", () => {
    const exists = idx((s) => s.id === "exists", "exists check");
    for (const step of steps.slice(exists + 1)) {
      expect(step.if).toBe("steps.exists.outputs.published != 'true'");
    }
  });

  it("builds the services from the chart tag's source", () => {
    const exportStep = steps[idx(named(/export .*source/i), "export")] as Step;
    expect(exportStep.run).toContain('git archive "$CHART_TAG"');
    const build = steps[idx(named(/^build$/i), "build")] as Step;
    expect(build.run).toContain("-f local/Dockerfile");
    expect(build.run).toContain('--build-arg SOURCE_DIR="$SOURCE_DIR"');
    expect(build.run).toContain('--build-arg LOCAL_IMAGE_VERSION="$VERSION"');
  });

  it("smoke-tests the built image before pushing it", () => {
    const build = idx(named(/^build$/i), "build");
    const smoke = idx(named(/smoke/i), "smoke");
    const push = idx(named(/^push$/i), "push");
    expect(build).toBeLessThan(smoke);
    expect(smoke).toBeLessThan(push);
    expect((steps[smoke] as Step).run).toContain("./local/smoke.sh");
    expect(workflowText.match(/docker push/g)?.length).toBe(2);
    expect((steps[push] as Step).run).toContain(
      'docker push "$IMAGE:$VERSION"',
    );
  });
});

describe("local/Dockerfile", () => {
  const dockerfile = read("local/Dockerfile");

  it("installs production dependencies from the lockfile", () => {
    expect(dockerfile).toContain("bun install --frozen-lockfile --production");
  });

  it("fails the build when the prisma CLI did not survive the install", () => {
    expect(dockerfile).toContain("for dir in . task-store admin; do");
    expect(dockerfile).toContain('test -e "$dir/node_modules/.bin/prisma"');
  });

  it("flattens to a single layer", () => {
    const froms = dockerfile.match(/^FROM .*$/gm) ?? [];
    expect(froms[froms.length - 1]).toBe("FROM scratch");
    expect(dockerfile).toContain("COPY --from=assembled / /");
  });

  it("exposes only the admin, metrics, task-store and chat ports", () => {
    expect(dockerfile).toMatch(/^EXPOSE 3001 3460 3002 3003$/m);
  });

  it("says authentication is off", () => {
    expect(dockerfile).toContain("authentication is off");
    expect(dockerfile).toContain("127.0.0.1");
  });
});

describe("local/entrypoint.sh", () => {
  const entrypoint = read("local/entrypoint.sh");

  it("generates secrets instead of shipping any", () => {
    expect(entrypoint).toContain("/dev/urandom");
    expect(entrypoint).toContain("umask 077");
  });

  it("keeps PostgreSQL on the loopback interface", () => {
    expect(entrypoint).toContain("listen_addresses=127.0.0.1");
  });

  it("tells the user authentication is off", () => {
    expect(entrypoint).toContain("Authentication is OFF");
  });

  it("does not treat an unreachable admin as every agent deleted", () => {
    expect(entrypoint).toContain('if ids="$(fetch_agent_ids)"; then');
  });
});
