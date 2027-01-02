import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");
const README_MD_PATH = join(import.meta.dir, "../../README.md");

let skillContent: string;
let readmeContent: string;

beforeAll(() => {
  skillContent = readFileSync(SKILL_MD_PATH, "utf-8");
  readmeContent = readFileSync(README_MD_PATH, "utf-8");
});

describe("SKILL.md — local task store setup (CRQ-1.2)", () => {
  it("points at scripts/doctor.sh and docs/task-store.md instead of inlining local setup", () => {
    expect(skillContent).toContain("scripts/doctor.sh");
    expect(skillContent).toContain("docs/task-store.md");
    expect(skillContent).not.toContain("### Local / HITL Setup");
  });

  it("does not mention 'contact your administrator' for setup", () => {
    expect(skillContent).not.toMatch(/contact your administrator/i);
  });

  it("still mentions managed/deployed setups and admin token minting", () => {
    expect(skillContent).toMatch(/managed|deployed/i);
    expect(skillContent).toContain("SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN");
  });

  it("states managed agents cannot mint tokens and the admin recipe is for operators and local/HITL", () => {
    expect(skillContent).toMatch(/managed agent holds only/i);
    expect(skillContent).toMatch(/cannot mint task-store tokens/i);
    expect(skillContent).toMatch(/for an operator, and for local or HITL runs/i);
  });

  it("keeps the Setup env check and the Managed section", () => {
    const setupSection = skillContent.match(
      /## Setup[\s\S]*?(?=## Authentication)/,
    );
    expect(setupSection).not.toBeNull();
    const section = setupSection?.[0] ?? "";
    expect(section).toContain("SHIPWRIGHT_TASK_STORE_URL:-(missing)");
    expect(section).toContain("Managed");
  });
});

describe("SKILL.md — Authentication section updates (CRQ-1.2)", () => {
  it("updates the Authentication section to cover both local and managed setups", () => {
    expect(skillContent).toMatch(/locally.*scripts\/local-store\.sh/i) ||
      expect(skillContent).toContain("Locally") ||
      expect(skillContent).toContain("managed agents");
  });

  it("mentions provisioning by agent harness for managed setups", () => {
    expect(skillContent).toContain("agent harness");
  });
});

describe("README.md — Task Store section updates (CRQ-1.2)", () => {
  it("contains scripts/local-store.sh in the Task Store section", () => {
    const taskStoreStart = readmeContent.indexOf("## Task Store");
    const nextSection = readmeContent.indexOf("\n## ", taskStoreStart + 1);
    const section = readmeContent.substring(taskStoreStart, nextSection);
    expect(section).toContain("scripts/local-store.sh");
  });

  it("includes a Quickstart (Local) section", () => {
    expect(readmeContent).toMatch(/### Quickstart \(Local\)/);
  });

  it("includes the eval command for local setup", () => {
    expect(readmeContent).toContain('eval "$(./scripts/local-store.sh)"');
  });

  it("mentions --down for tearing down the local stack", () => {
    const taskStoreStart = readmeContent.indexOf("## Task Store");
    const nextSection = readmeContent.indexOf("\n## ", taskStoreStart + 1);
    const section = readmeContent.substring(taskStoreStart, nextSection);
    expect(section).toContain("./scripts/local-store.sh --down");
  });

  it("includes a Managed / Deployed section", () => {
    const taskStoreStart = readmeContent.indexOf("## Task Store");
    const nextSection = readmeContent.indexOf("\n## ", taskStoreStart + 1);
    const section = readmeContent.substring(taskStoreStart, nextSection);
    expect(section).toMatch(/Managed|Deployed/);
  });
});

describe("SKILL.md — cron origin convention (SCM-8.2)", () => {
  it("documents originKind cron + originRef = system-cron definition id for cron follow-on tasks", () => {
    const section = skillContent.slice(
      skillContent.indexOf("### Append new tasks"),
    );
    expect(section).toContain('originKind: "cron"');
    expect(section).toContain("system-cron definition id");
    expect(section).toContain("test-readiness");
    expect(section).toContain("docs-freshness");
    expect(section).toContain("--origin-cron");
  });
});

describe("SKILL.md — cron sessions (system-cron-sessions-3.1)", () => {
  it("documents the derived session rule, explicit-session-wins and invalid-slug behavior", () => {
    expect(skillContent).toContain("{originRef}-{repo-slug}");
    expect(skillContent).toContain("lowercased");
    expect(skillContent).toContain("explicit `session`");
    expect(skillContent).toContain("always wins");
    expect(skillContent).toContain("not a valid session slug");
    expect(skillContent).toContain("skipped with a warning");
  });

  it("documents the PATCH Session row and GET /sessions visibility", () => {
    expect(skillContent).toContain("also creates the `Session` row");
    expect(skillContent).toContain("`GET /sessions`");
    expect(skillContent).toContain("unowned group");
  });
});

describe("SKILL.md — cursor paging contract (TPG-1.2)", () => {
  it("documents cursor/nextCursor and the follow-until-null snippet", () => {
    expect(skillContent).toContain("nextCursor");
    expect(skillContent).toContain("?cursor=");
    expect(skillContent).toMatch(/until it is `null`/);
    expect(skillContent).toContain("`?offset` is no longer accepted");
  });

  it("no longer describes offset paging (only the removal note mentions offset)", () => {
    const stripped = skillContent.replace(
      "`?offset` is no longer accepted: a leftover `?offset` is a `400` on `GET /tasks` and `GET /sessions` (unknown query parameters are rejected there) and is ignored on the other list routes.",
      "",
    );
    expect(stripped).not.toContain("offset");
  });

  it("names every cursor-paginated list route", () => {
    for (const route of [
      "/tasks",
      "/prs",
      "/prs/:id/events",
      "/tasks/:id/events",
      "/sessions",
      "/verification-checks",
      "/coverage-snapshots",
      "/cron-runs",
      "/patrol-findings",
      "/system-crons/:id/triggers",
    ]) {
      expect(skillContent).toContain(`\`${route}\``);
    }
  });

  it("documents cursor on the /prs table row", () => {
    const prsRow = skillContent
      .split("\n")
      .find((l) => l.includes("| `GET` | `/prs` |"));
    expect(prsRow).toBeDefined();
    expect(prsRow).toContain("?cursor");
    expect(prsRow).toContain("nextCursor");
  });
});

describe("SKILL.md — plan write endpoint (PWE-3.2)", () => {
  it("documents POST /sessions/{slug}/plan and its body and response", () => {
    expect(skillContent).toContain("POST /sessions/{slug}/plan");
    expect(skillContent).toContain("planDocumentId");
    expect(skillContent).toContain("inserted");
    expect(skillContent).toContain("/shipwright:plan-session");
  });

  it("lists the plan endpoint in the API reference table", () => {
    expect(skillContent).toMatch(
      /\|\s*`POST`\s*\|\s*`\/sessions\/:slug\/plan`/,
    );
  });

  it("keeps POST /tasks/bulk documented for the other fix skills", () => {
    expect(skillContent).toMatch(/\|\s*`POST`\s*\|\s*`\/tasks\/bulk`/);
    expect(skillContent).toContain("fix skills");
    expect(skillContent).toContain("error-fix");
  });
});

describe("SKILL.md — finding routing contract (PCR-2.3)", () => {
  it("documents the auto, review and plan routes", () => {
    expect(skillContent).toContain("Finding routing (auto / review / plan)");
    expect(skillContent).toMatch(/\*\*auto\*\*/);
    expect(skillContent).toMatch(/\*\*review\*\*/);
    expect(skillContent).toMatch(/\*\*plan\*\*/);
    expect(skillContent).toContain('kind: "prd"');
  });

  it("documents the needs-review: prefix and the unblock call", () => {
    expect(skillContent).toContain("needs-review:");
    expect(skillContent).toContain("POST /tasks/{id}/unblock");
  });

  it("keeps the credential exception and the cron origin stamp", () => {
    expect(skillContent).toMatch(/credential rotation\/revocation/i);
    expect(skillContent).toContain('originKind: "cron"');
  });

  it("links to the single system-cron contract in docs/task-store.md", () => {
    expect(skillContent).toContain("System-cron contract");
  });
});

describe("SKILL.md — session owners (ACM-8.3)", () => {
  it("documents session-only ownership, PATCH /sessions/{slug} and remember-my-email", () => {
    const s = skillContent.slice(skillContent.indexOf("### Session owners"));
    expect(s).toContain("Owners live on **sessions**, not tasks");
    expect(s).toContain("PATCH /sessions/{slug}");
    expect(s).toContain("remember my email");
    expect(s).toContain("`git config user.email` is never used");
    expect(s).toContain("never write an owner email to a committed file".replace("never", "Never"));
  });
});

describe("SKILL.md — GET /sessions and waiting semantics (SWOH-2.1)", () => {
  it("has a GET /sessions section", () => {
    expect(skillContent).toContain("## `GET /sessions`");
  });

  it("lists every filter and sort value", () => {
    const section = skillContent.match(
      /## `GET \/sessions`[\s\S]*?(?=\n## )/,
    )?.[0];
    expect(section).toBeDefined();
    for (const name of [
      "state", "org", "repo", "owner", "ownerId", "q", "agentId",
      "sort", "limit", "cursor", "waitingSince", "lastActivityAt",
      "createdAt", "waiting", "active", "closed", "empty", "archived", "all",
      "waitingTasks",
    ]) {
      expect(section).toContain(`\`${name}\``);
    }
  });

  it("defines the three waiting kinds", () => {
    for (const kind of ["blocked", "pr_blocked", "hitl"]) {
      expect(skillContent).toContain(`\`${kind}\` —`);
    }
  });

  it("says not to use ?hitl=true for waiting questions", () => {
    expect(skillContent).toMatch(/Do not use `GET \/tasks\?hitl=true`/);
  });
});

describe("SKILL.md — Slack recipes and unblock actions (SWOH-2.2)", () => {
  let section = "";
  beforeAll(() => {
    section = skillContent.slice(
      skillContent.indexOf("### Slack recipes"),
      skillContent.indexOf("## Full API reference"),
    );
  });

  it("has level 1, level 2 and level 3 recipes and the org variant", () => {
    expect(section).toContain("**Level 1");
    expect(section).toContain("GET /sessions?state=waiting&sort=waitingSince");
    expect(section).toContain("**Level 2");
    expect(section).toContain("**without**");
    expect(section).toContain("`id — title (kind)`");
    expect(section).toContain("**Level 3");
    expect(section).toContain("**Org variant:**");
    expect(section).toContain("org={org}");
  });

  it("puts mine first, then unowned", () => {
    expect(section).toContain("**mine first**");
    expect(section).toContain("**unowned**");
    expect(section).toContain("[Name <email>]:");
  });

  it("has the kind-to-action table with PR record id semantics", () => {
    expect(section).toContain("/shipwright:hitl");
    expect(section).toContain("POST /tasks/{id}/unblock");
    expect(section).toContain("`blockedReason`");
    expect(section).toContain("POST /prs/{id}/unblock");
    expect(section).toContain("PR record id");
    expect(section).toContain("not** the PR number");
  });

  it("enforces one task at a time with confirmation and no batch", () => {
    expect(section).toContain("one task at a time");
    expect(section).toContain("only after the owner confirms");
    expect(section).toContain("never batch");
  });

  it("lists at least four example phrases", () => {
    const phrases = section
      .split("Example phrases")[1]
      .split("\n")
      .filter((l) => l.startsWith('- "'));
    expect(phrases.length).toBeGreaterThanOrEqual(4);
  });
});

describe("SKILL.md — frontmatter description triggers (SWOH-3.1)", () => {
  const getDescription = (): string => {
    const fm = skillContent.match(/^---\n([\s\S]*?)\n---/);
    expect(fm).not.toBeNull();
    const desc = (fm?.[1] ?? "").match(/description:\s*>\s*\n([\s\S]*)$/);
    expect(desc).not.toBeNull();
    return (desc?.[1] ?? "").replace(/\s+/g, " ").trim();
  };

  it("names the waiting/blocked/unblock trigger phrases", () => {
    const d = getDescription();
    expect(d).toContain("what's waiting on me");
    expect(d).toContain("what sessions are waiting");
    expect(d).toContain("what's blocked");
    expect(d).toContain("unblock <session>");
  });

  it("points at GET /sessions?state=waiting instead of GET /tasks?hitl=true", () => {
    const d = getDescription();
    expect(d).toContain("GET /sessions?state=waiting");
    expect(d).toContain("mine first by requester email");
    expect(d).toContain("then unowned");
    expect(d).toContain("skip other people's sessions");
    expect(d).toContain("instead of GET /tasks?hitl=true");
  });

  it("keeps the ready-task / transition wording and does not invite appending build tasks", () => {
    const d = getDescription();
    expect(d).toContain("pick the next ready task");
    expect(d).toContain("mark status transitions");
    expect(d).not.toContain("append new tasks");
  });
});

describe("task-schema.md — priority enum", () => {
  const schema = readFileSync(
    join(import.meta.dir, "references", "task-schema.md"),
    "utf8",
  );
  it("documents the low|medium|high enum with default medium", () => {
    expect(schema).toContain("`low` \\| `medium` \\| `high`");
    expect(schema).toContain("default `medium`");
  });
  it("documents that patrol fix skills write low", () => {
    expect(schema).toContain("always write `low`");
  });
});
