// GENERATED FILE — do not edit by hand.
// Produced by scripts/generate-mcp-tools.ts from task-store/openapi.json.
// Regenerate with: bun run generate:mcp-tools

/** An MCP tool derived from a single task-store OpenAPI operation. */
export interface GeneratedTool {
  /** snake_case tool name, e.g. "tasks_list". */
  name: string;
  /** Human-readable description (from the OpenAPI operation summary). */
  description: string;
  /** JSON Schema for the tool's arguments. */
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties?: boolean;
  };
  /** HTTP method to call on the task-store API. */
  method: string;
  /** Original OpenAPI path template, e.g. "/tasks/{id}/claim". */
  pathTemplate: string;
  /** Names of query-string parameters. */
  queryParams: string[];
  /** Names of path parameters (substituted into pathTemplate). */
  pathParams: string[];
  /** True if the operation accepts a JSON request body. */
  hasBody: boolean;
  /** True when the request body is a JSON array (not an object).
   * The input schema exposes an `items` property of type `array`;
   * `callTool` sends `args.items` directly as the body. */
  hasArrayBody?: boolean;
}

export const generatedTools: GeneratedTool[] = [
  {
    name: "tasks_list",
    description: "List tasks",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          example: "pending",
        },
        state: {
          type: "string",
          enum: ["open", "closed", "in_progress", "ready", "blocked"],
          example: "open",
        },
        source: {
          type: "string",
          example: "entropy-fix",
        },
        session: {
          type: "string",
          example: "session-123",
        },
        repo: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org/repo",
          description:
            "Filter by repo (`org/repo` format). Repeatable — pass `?repo=` multiple times to match any repo in the list (e.g. `?repo=org/a&repo=org/b`). A single `?repo=` behaves identically to before (exact match).",
        },
        org: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org",
          description:
            "Filter by org — matches any repo whose `org/repo` string starts with `<org>/`. Repeatable — pass `?org=` multiple times to match any of several orgs. Combines with `repo` as an AND filter.",
        },
        assignee: {
          type: "string",
          example: "user@example.com",
        },
        owner: {
          type: "string",
          example: "dev@example.com",
          description:
            "Only tasks whose session is owned by the principal this email resolves to (matched on ownerId, same account). An email with no matching principal matches nothing.",
        },
        ownerId: {
          type: "string",
          example: "cmember123",
          description:
            "Only tasks whose session's ownerId (AccountMember.id or Agent.id) equals this exactly (same account).",
        },
        originKind: {
          type: "string",
          enum: ["document", "skill", "cron", "human"],
          example: "cron",
          description:
            "Only tasks with this origin kind. Typed origin of the task: one of document, skill, cron, human. Writes and the `?originKind=` filter share this one list; any other value is 400.",
        },
        originRef: {
          type: "string",
          example: "test-readiness",
          description:
            "Only tasks with this origin ref (exact match). For cron tasks this is the SystemCronDefinition id.",
        },
        claimedBy: {
          type: "string",
          example: "agent-id-123",
        },
        branch: {
          type: "string",
          example: "feat/feature-x",
        },
        pr: {
          type: "string",
          example: "42",
        },
        limit: {
          type: "string",
          example: "50",
        },
        column: {
          type: "string",
          enum: ["planning", "ideas", "queued", "in_progress", "blocked"],
          example: "blocked",
          description:
            "Only tasks the admin board places in this column (planning, ideas, queued, in_progress, blocked) — identical to bucketTaskColumn, including dependency-blocked, hitl and PR-blocked tasks. Composes with limit/cursor; `total` is the exact column size. Paginated list only; an unknown value is a 400.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque keyset cursor from a previous response's `nextCursor`. Returns rows after that (createdAt, id) position. A malformed cursor is a 400. Paginated list only.",
        },
        fields: {
          type: "string",
          example: "status,repo",
          description:
            "Comma-separated field projection. Each record then carries exactly `id` plus the named fields (any Task column, or the derived `blockedBy`, `owner`, `ownerId`, `ownerType`); the response envelope is unchanged. Stored columns are projected at the database query and derived fields are computed only when named. An unknown field is a 400 naming it. With `fields`, `limit` may be up to 1000 (a larger value is a 400); without it, behavior is unchanged. The keyset cursor behaves identically with or without `fields`.",
        },
        ready: {
          type: "string",
          enum: ["true", "false"],
          example: "true",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: narrow results to one account. Ignored for agent tokens, which are always pinned to their own account.",
        },
        hitl: {
          type: "string",
          enum: ["true", "false"],
          example: "true",
        },
        kind: {
          type: "string",
          enum: ["dev", "prd", "initiative", "idea", "command"],
          example: "prd",
          description:
            "Filter by TaskKind. Combines with every other filter as an AND. Note `?kind=<prd|initiative|idea|command>&ready=true` is always empty — ready.ts excludes every non-dev kind structurally.",
        },
        scopeAgentIds: {
          type: "string",
          example: "agent-a,agent-b",
          description:
            "Admin tokens only: comma-separated agent ids. With `scopeRepos`, restricts the list to tasks whose `assignee` is in these ids OR whose `repo` is in `scopeRepos` (assignee only, not claimedBy). The scope is active when either param is present; an empty scope returns no tasks. ANDs with every other filter. Agent tokens get a 400 — they cannot widen their own visibility.",
        },
        repos: {
          type: "string",
          example: "org/a,org/b",
          description:
            "Admin tokens only: comma-separated repos (`org/repo`) restricting the list (and its total) to tasks in those repos. An empty value returns no tasks; absent is unrestricted. Ignored for agent tokens (their own repo scope wins).",
        },
        scopeRepos: {
          type: "string",
          example: "org/a,org/b",
          description:
            "Admin tokens only: comma-separated repos (`org/repo`). See `scopeAgentIds`.",
        },
        sort: {
          type: "string",
          enum: ["asc", "desc"],
          example: "asc",
        },
        updatedSince: {
          type: "string",
          example: "2026-01-01T00:00:00.000Z",
          description:
            "Only return tasks with updatedAt >= this ISO timestamp. A conservative pre-filter, not a precise sync anchor.",
        },
        createdFrom: {
          type: "string",
          example: "2026-11-01T00:00:00.000Z",
          description:
            "Only return tasks with createdAt >= this ISO timestamp (inclusive). Applies to the paginated list only, not `?state=ready|blocked`.",
        },
        createdTo: {
          type: "string",
          example: "2026-11-08T00:00:00.000Z",
          description:
            "Only return tasks with createdAt <= this ISO timestamp (inclusive). Applies to the paginated list only, not `?state=ready|blocked`.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/tasks",
    queryParams: [
      "status",
      "state",
      "source",
      "session",
      "repo",
      "org",
      "assignee",
      "owner",
      "ownerId",
      "originKind",
      "originRef",
      "claimedBy",
      "branch",
      "pr",
      "limit",
      "column",
      "cursor",
      "fields",
      "ready",
      "accountId",
      "hitl",
      "kind",
      "scopeAgentIds",
      "repos",
      "scopeRepos",
      "sort",
      "updatedSince",
      "createdFrom",
      "createdTo",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "tasks_create",
    description: "Create a task",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account to write to. When omitted, the deployment's only account, else the one account every repo involved resolves to; otherwise a 422 (or a 503 when the account lookup fails) listing the choices. Ignored for agent tokens, which always write to their own account.",
        },
        reasonCode: {
          type: ["string", "null"],
          example: "needs_decision",
          description:
            "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
        },
        title: {
          type: "string",
          minLength: 1,
          example: "Implement feature X",
        },
        status: {
          type: "string",
          minLength: 1,
          example: "pending",
        },
        repo: {
          type: ["string", "null"],
          example: "org/repo",
        },
        session: {
          type: "string",
          example: "session-123",
        },
        description: {
          type: "string",
          example: "Task description",
        },
        layer: {
          type: "string",
          example: "service",
        },
        branch: {
          type: "string",
          example: "feat/feature-x",
        },
        pr: {
          example: 42,
          description:
            'PR number. Accepts a positive integer, an integer string (`"42"`), or a github.com pull-request URL (`https://github.com/<owner>/<repo>/pull/<n>`); stored as the integer. Any other value is rejected with 400 by the handler (not the schema, so the error message names the accepted forms).',
        },
        dependencies: {
          type: "array",
          items: {
            type: "string",
          },
          description:
            "Dependency task ids. An entry is `ID` (satisfied by any closed status) or `ID@released` / `ID@deployed` (satisfied when the dependency has the matching releasedAt / deployedAt timestamp at a closed status, or is done/cancelled). Any other `@` suffix (e.g. `ID@merged`, `ID@`) is rejected with 400 on create, PATCH, bulk and session plan POST, and task ids may not contain `@`.",
          example: [],
        },
        acceptanceCriteria: {
          type: "array",
          items: {
            type: "string",
          },
          example: [],
        },
        assignee: {
          type: "string",
          example: "user@example.com",
        },
        priority: {
          type: ["string", "null"],
          enum: ["low", "medium", "high", null],
          example: "high",
          description:
            "`low | medium | high`; other values are rejected with 400. Null/absent defaults to `medium` on create.",
        },
        type: {
          type: "string",
          example: "feature",
        },
        source: {
          type: "string",
          example: "manual",
        },
        owner: {
          description:
            "ACM-8.6: accepted and ignored — a task's owner is its session's. Older plugins still send it.",
        },
        ownerId: {
          description: "ACM-8.6: accepted and ignored (see `owner`).",
        },
        ownerType: {
          description: "ACM-8.6: accepted and ignored (see `owner`).",
        },
        planDocumentId: {
          type: ["string", "null"],
          example: "doc-plan-1",
        },
        specDocumentId: {
          type: ["string", "null"],
          example: "doc-spec-1",
        },
        originKind: {
          type: ["string", "null"],
          enum: ["document", "skill", "cron", "human", null],
          example: "skill",
          description:
            "Typed origin of the task: one of document, skill, cron, human. Writes and the `?originKind=` filter share this one list; any other value is 400.",
        },
        originRef: {
          type: ["string", "null"],
          example: "plan-session",
        },
        docsSkipReason: {
          type: ["string", "null"],
          example: "no docs affected",
          description:
            "Why the dev-task docs-refresher was skipped, set at hand-off. Optional; null/omitted when it ran or was not recorded.",
        },
        specComplianceResult: {
          type: ["array", "null"],
          items: {
            type: "object",
            properties: {
              criterion: {
                type: "string",
              },
              result: {
                type: "string",
                enum: ["met", "partial", "not_met"],
              },
            },
            required: ["criterion", "result"],
          },
          example: [
            {
              criterion: "accepts the fields",
              result: "met",
            },
          ],
          description:
            "Per-criterion spec-compliance outcome from dev-task, as `{criterion, result: met|partial|not_met}[]`. Optional; a malformed value is a 400.",
        },
        ciGateResult: {
          type: ["string", "null"],
          example: "passed",
          description:
            "CI gate outcome recorded at hand-off (e.g. `passed`, `failed`, `none`). Optional free string.",
        },
        causedByPr: {
          type: ["string", "null"],
          example: "org/repo#12",
          description:
            "The PR this task was filed to fix a defect from, as `org/repo#number`. Distinct from `pr`, which is the PR this task itself produces. Set by the filer, never inferred; first write wins (once set, later writes are ignored). A malformed value is a 400. Counted as `linkedDefects` on the named PR.",
        },
        kind: {
          type: "string",
          enum: ["dev", "prd", "initiative", "idea", "command"],
          example: "dev",
          description: "What the task is (TKD-1.1). Defaults to `dev`.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks",
    queryParams: ["accountId"],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "tasks_bulk",
    description: "Bulk insert tasks",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account to write to. When omitted, the deployment's only account, else the one account every repo involved resolves to; otherwise a 422 (or a 503 when the account lookup fails) listing the choices. Ignored for agent tokens, which always write to their own account.",
        },
        items: {
          type: "array",
          description: "Array of items to submit as the request body.",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                minLength: 1,
                example: "Implement feature X",
              },
              status: {
                type: "string",
                minLength: 1,
                example: "pending",
              },
              repo: {
                type: ["string", "null"],
                example: "org/repo",
              },
              pr: {
                example: 42,
                description:
                  'PR number. Accepts a positive integer, an integer string (`"42"`), or a github.com pull-request URL (`https://github.com/<owner>/<repo>/pull/<n>`); stored as the integer. Any other value is rejected with 400 by the handler (not the schema, so the error message names the accepted forms).',
              },
            },
            additionalProperties: {},
          },
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/bulk",
    queryParams: ["accountId"],
    pathParams: [],
    hasBody: true,
    hasArrayBody: true,
  },
  {
    name: "tasks_by_pr",
    description: "Mark merged tasks deployed or released by PR number",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          minLength: 1,
          example: "org/repo",
        },
        prNumbers: {
          type: "array",
          items: {
            type: "integer",
            exclusiveMinimum: 0,
          },
          minItems: 1,
          maxItems: 100,
          example: [101, 102],
          description: "PR numbers of `repo`, 1 to 100 positive integers.",
        },
        status: {
          type: "string",
          enum: ["deployed", "released"],
          example: "deployed",
        },
        at: {
          type: "string",
          minLength: 1,
          example: "2026-07-02T00:00:00.000Z",
          description:
            "ISO timestamp stamped into deployedAt/releasedAt. Defaults to now.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/tasks/by-pr",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "tasks_distinct",
    description: "Get distinct session and repo values",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/tasks/distinct",
    queryParams: [],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "tasks_get",
    description: "Get a task by ID",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/tasks/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_update",
    description: "Update a task",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        reasonCode: {
          type: ["string", "null"],
          example: "needs_decision",
          description:
            "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
        },
        pr: {
          example: 42,
          description:
            'PR number. Accepts a positive integer, an integer string (`"42"`), or a github.com pull-request URL (`https://github.com/<owner>/<repo>/pull/<n>`); stored as the integer. Any other value is rejected with 400 by the handler (not the schema, so the error message names the accepted forms).',
        },
        priority: {
          type: ["string", "null"],
          enum: ["low", "medium", "high", null],
          example: "high",
          description:
            "`low | medium | high`; other values are rejected with 400.",
        },
        docsSkipReason: {
          type: ["string", "null"],
          example: "no docs affected",
          description:
            "Why the dev-task docs-refresher was skipped, set at hand-off. Optional; null/omitted when it ran or was not recorded.",
        },
        specComplianceResult: {
          type: ["array", "null"],
          items: {
            type: "object",
            properties: {
              criterion: {
                type: "string",
              },
              result: {
                type: "string",
                enum: ["met", "partial", "not_met"],
              },
            },
            required: ["criterion", "result"],
          },
          example: [
            {
              criterion: "accepts the fields",
              result: "met",
            },
          ],
          description:
            "Per-criterion spec-compliance outcome from dev-task, as `{criterion, result: met|partial|not_met}[]`. Optional; a malformed value is a 400.",
        },
        ciGateResult: {
          type: ["string", "null"],
          example: "passed",
          description:
            "CI gate outcome recorded at hand-off (e.g. `passed`, `failed`, `none`). Optional free string.",
        },
        causedByPr: {
          type: ["string", "null"],
          example: "org/repo#12",
          description:
            "The PR this task was filed to fix a defect from, as `org/repo#number`. Distinct from `pr`, which is the PR this task itself produces. Set by the filer, never inferred; first write wins (once set, later writes are ignored). A malformed value is a 400. Counted as `linkedDefects` on the named PR.",
        },
        kind: {
          type: "string",
          enum: ["dev", "prd", "initiative", "idea", "command"],
          example: "initiative",
          description:
            "Change what the task is (INI-1.1) — e.g. promote an `idea` to an `initiative`, or an `initiative` to `dev`.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/tasks/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_delete",
    description: "Delete a task",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "DELETE",
    pathTemplate: "/tasks/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_claim",
    description: "Atomically claim a task",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        claimedBy: {
          type: "string",
          example: "agent-id-123",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/claim",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_heartbeat",
    description: "Touch heartbeatAt on a claimed task",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/heartbeat",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_complete",
    description: "Mark a task as done",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/complete",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_fail",
    description: "Mark a task as blocked",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        reason: {
          type: "string",
          example: "build failed",
        },
        reasonCode: {
          type: ["string", "null"],
          example: "ci_needs_human",
          description:
            "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/fail",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_release",
    description: "Release a task back to pending",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/release",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_skip",
    description:
      "Record a skip — increments skipCount, auto-blocks at threshold",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        reason: {
          type: "string",
          example: "dev-task:deferred:unmet-hidden-requirement",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/skip",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_reset",
    description: "Reset skip tracking — skipCount back to 0",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/skip/reset",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tasks_unblock",
    description:
      "Atomically unblock a task to pending, pr_open, merged, deployed or released",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        to: {
          type: "string",
          enum: ["pending", "pr_open", "merged", "deployed", "released"],
          description:
            "Target status. Omit to infer from task.pr and the PR record (never deployed/released).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/unblock",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_gate",
    description:
      "Record a required-dispatch gate outcome for a dev-task run — report mode writes only an event; enforce mode also applies block transitions",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        phase: {
          type: "string",
          enum: ["review", "dev-task"],
          example: "review",
          description: "The gated phase whose run this outcome is for.",
        },
        outcome: {
          type: "string",
          enum: ["pass", "miss", "exempt"],
          example: "miss",
          description:
            "`pass` (every required dispatch ran), `miss` (one or more did not) or `exempt` (the run ended in an early exit before producing a review or PR).",
        },
        missing: {
          type: "array",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 200,
          },
          maxItems: 20,
          default: [],
          example: ["shipwright:code-reviewer"],
          description:
            "Required dispatch types the run did not make. Non-empty on a `miss`, empty otherwise.",
        },
        mode: {
          type: "string",
          enum: ["report", "enforce"],
          default: "report",
          example: "report",
          description:
            "Gate mode. `report` (default) appends a gate event and changes no other state. `enforce` also applies the gate transitions (hold, withdraw review, block, clear) in the same transaction.",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          example: "silent",
          description: "Why the run was exempt (e.g. `silent`, a skip reason).",
        },
        runId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          example: "cmrchtve8000bcf0182orcsbb",
          description:
            "Optional id of the run the outcome belongs to. Stored in the gate event's JSON value only; omit it and older records stay valid.",
        },
        statedReasons: {
          type: "array",
          items: {
            type: "object",
            properties: {
              step: {
                type: "string",
                minLength: 1,
                maxLength: 100,
                example: "shipwright:code-reviewer",
                description: "Id of the required step the reason is about.",
              },
              reason: {
                type: "string",
                minLength: 1,
                maxLength: 300,
                description:
                  "Short self-reported reason, already scrubbed of secret patterns by the caller.",
              },
            },
            required: ["step", "reason"],
          },
          maxItems: 20,
          description:
            "Optional self-reported reasons for missed required steps. Distinct from `reason` (why a run was exempt). Stored in the gate event's JSON value only and never changes the gate outcome.",
        },
      },
      required: ["id", "phase", "outcome"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/gate",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_closing_message",
    description:
      "Record a run's closing message as one TaskEvent — no other state changes",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        runId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          example: "cmrchtve8000bcf0182orcsbb",
          description: "Id of the loop run whose closing message this is.",
        },
        phase: {
          type: "string",
          minLength: 1,
          maxLength: 50,
          example: "dev-task",
          description: "Phase the run executed (dev-task, review or patch).",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 6000,
          description:
            "The run's final message, already scrubbed of secret patterns and capped by the caller.",
        },
      },
      required: ["id", "runId", "message"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tasks/{id}/closing-message",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tasks_events",
    description:
      "Fetch a task's TaskEvent audit trail, ordered by `at` ascending (oldest first)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx1234567890",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of events. A malformed cursor is a 400.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/tasks/{id}/events",
    queryParams: ["limit", "cursor"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "tokens_list",
    description: "List all tokens",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/tokens",
    queryParams: [],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "tokens_create",
    description: "Create a new token — raw value returned exactly once",
    inputSchema: {
      type: "object",
      properties: {
        label: {
          type: "string",
          example: "ci-runner",
        },
        agentId: {
          type: "string",
          example: "agent-id-123",
        },
        readOnly: {
          type: "boolean",
          example: false,
          description:
            "Mint a read-only token: GET/HEAD/OPTIONS only, every write returns 403. Defaults to false (writable).",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/tokens",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "tokens_update",
    description: "Update token label and/or agentId",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clxtoken123456",
        },
        label: {
          type: "string",
          example: "ci-runner",
        },
        agentId: {
          type: "string",
          example: "agent-id-123",
        },
        readOnly: {
          type: "boolean",
          example: false,
          description:
            "Mint a read-only token: GET/HEAD/OPTIONS only, every write returns 403. Defaults to false (writable).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/tokens/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "tokens_delete",
    description: "Revoke a token",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clxtoken123456",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "DELETE",
    pathTemplate: "/tokens/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_list",
    description: "List pull requests",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org/repo",
          description:
            "Filter by repo. Repeatable (?repo=a&repo=b) to match any of several repos.",
        },
        repos: {
          type: "string",
          example: "org/a,org/b",
          description:
            "Admin tokens only: comma-separated repos restricting the list (and its total) to PRs in those repos. An empty value returns no PRs; absent is unrestricted. Ignored for agent tokens (their own repo scope wins).",
        },
        org: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org",
          description:
            "Filter by org — matches repos whose 'org/repo' starts with '<org>/'. Repeatable (?org=a&org=b) to match any of several orgs. Composable with repo (AND).",
        },
        prNumber: {
          type: "string",
          example: "42",
          description: "PR number (parsed as integer)",
        },
        state: {
          type: "string",
          enum: ["open", "merged", "closed"],
          example: "open",
        },
        reviewState: {
          type: "string",
          enum: ["pending", "in_progress", "posted", "approved"],
          example: "pending",
        },
        staged: {
          type: "string",
          enum: ["true", "false"],
          example: "false",
          description: "Filter by staged flag",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        ciChecked: {
          type: "string",
          enum: ["true", "false"],
          example: "false",
          description:
            "CI completeness filter on `ciCheckedAt`: false returns only PRs whose CI results are not complete (ciCheckedAt is null), true only complete ones. Omit for no filter. Compose with `state=merged` to list merged PRs still needing a CI check.",
        },
        ready: {
          type: "string",
          enum: ["true", "false"],
          example: "true",
          description:
            "When true, return only unclaimed PRs (claimedBy IS NULL) — mirrors /tasks?ready=true. Composable with other filters (repo, state, reviewState); does not itself apply state/reviewState eligibility rules the way claim-next does.",
        },
        blocked: {
          type: "string",
          enum: ["true", "false"],
          example: "true",
          description:
            "When true, return only PRs considered blocked: pr.blocked===true OR (linked task exists AND task.status==='blocked'). Task.hitl is not consulted — post-redesign, Type A tasks (the only ones that keep hitl:true) never have a linked PR. Composable with other filters (e.g. state=open).",
        },
        fields: {
          type: "string",
          example: "state,reviewState",
          description:
            "Comma-separated field projection. Each record then carries exactly `id` plus the named fields (any PullRequest column, or the `findings` / `events` relations); the response envelope is unchanged. Stored columns are projected at the database query, and the findings/events joins are skipped unless named. An unknown field is a 400 naming it. With `fields`, `limit` may be up to 1000 (a larger value is a 400); without it, behavior is unchanged. The keyset cursor (including the `?blocked=true` offset cursor) behaves identically with or without `fields`.",
        },
        sort: {
          type: "string",
          enum: ["asc", "desc"],
          example: "asc",
          description:
            "Order results by createdAt. Default is ascending (asc), preserving current behavior for existing callers. Unrelated to claim-next's own deterministic ordering.",
        },
        updatedSince: {
          type: "string",
          example: "2026-01-01T00:00:00.000Z",
          description:
            "Only return PRs with updatedAt >= this ISO timestamp. A conservative pre-filter, not a precise sync anchor.",
        },
        origin: {
          type: "string",
          example: "shipwright,ci",
          description:
            "Comma-separated list of PrOrigin values (shipwright, ci, dependency_bot, human, unknown). Matches rows whose origin is any of the given values.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of pull requests. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs",
    queryParams: [
      "repo",
      "repos",
      "org",
      "prNumber",
      "state",
      "reviewState",
      "staged",
      "limit",
      "ciChecked",
      "ready",
      "blocked",
      "fields",
      "sort",
      "updatedSince",
      "origin",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "prs_claim",
    description: "Claim a pull request (atomic)",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Repository in org/repo format",
        },
        prNumber: {
          type: "integer",
          example: 42,
          description: "Pull request number",
        },
        commitSha: {
          type: "string",
          example: "abc123def456",
          description: "Commit SHA to associate",
        },
        claimedBy: {
          type: "string",
          example: "agent-id-123",
          description: "Agent claiming this PR (admin tokens only)",
        },
        phase: {
          type: "string",
          enum: ["review", "patch", "merge"],
          example: "patch",
          description:
            "Pipeline phase this claim is for (defaults to 'review' when omitted)",
        },
        prCreatedAt: {
          type: "string",
          example: "2026-01-01T00:00:00.000Z",
          description:
            "ISO timestamp of the GitHub PR's actual creation time. Only applied on first claim (record creation); ignored on subsequent claims since the field is immutable once set.",
        },
        authorLogin: {
          type: ["string", "null"],
          example: "octocat",
          description:
            "PR author's GitHub login (POM-1.2). Used server-side to derive `origin` (first-write-wins) and refreshed unconditionally on every claim.",
        },
        headRef: {
          type: ["string", "null"],
          example: "feat/some-branch",
          description:
            "PR's head branch name (POM-1.2). Used server-side to derive `origin` (first-write-wins) and refreshed unconditionally on every claim.",
        },
        title: {
          type: ["string", "null"],
          example: "Add the origin metrics dimension",
          description:
            "PR title (POM-1.2). Refreshed unconditionally on every claim.",
        },
        authorIsBot: {
          type: "boolean",
          example: true,
          description:
            "True when the caller's GitHub client reports `is_bot: true` for the PR author (POF-1.1), e.g. `gh pr list --json author` normalizing a bot author to `app/<slug>`. Used server-side to derive `origin`, checked ahead of the legacy `authorLogin` string matching.",
        },
        hasAutomatedLabel: {
          type: "boolean",
          example: false,
          description:
            "True when the PR carries a label indicating CI/automation opened it (POF-1.1). Used server-side to derive `origin='ci'`, independent of `authorLogin`.",
        },
        hasShipwrightLabel: {
          type: "boolean",
          example: false,
          description:
            "True when the PR carries a label indicating Shipwright itself opened it (POF-1.1). Used server-side to derive `origin='shipwright'` at the same precedence step as a linked Task row — no linked task is required.",
        },
      },
      required: ["repo", "prNumber", "commitSha"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/claim",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "prs_claim_next",
    description: "Atomic find-and-claim of oldest eligible PR",
    inputSchema: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          example: "agent-id-123",
          description:
            "Agent ID (admin tokens only; agent tokens use token identity)",
        },
        maxConcurrent: {
          type: "integer",
          example: 1,
          description: "Maximum concurrent PRs to claim",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/claim-next",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "prs_census",
    description: "Batch upsert PR origin/author/branch/title/state metadata",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Array of items to submit as the request body.",
          items: {
            $ref: "#/components/schemas/CensusEntry",
          },
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/census",
    queryParams: [],
    pathParams: [],
    hasBody: true,
    hasArrayBody: true,
  },
  {
    name: "prs_cursor",
    description: "Get the census incremental-search-window cursor for a repo",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Repository in org/repo format.",
        },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs/census/cursor",
    queryParams: ["repo"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "prs_get",
    description: "Fetch a single pull request",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_update",
    description: "Update pull request fields",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        reasonCode: {
          type: ["string", "null"],
          example: "main_red",
          description:
            "Optional block reason code (open string). When given with a write that sets `blocked: true` it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/prs/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_heartbeat",
    description: "Touch heartbeatAt for a claimed PR",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/heartbeat",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_complete",
    description: "Mark PR review as complete (reviewState=posted)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/complete",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_patch",
    description:
      "Increment patchCycles and conditionally reset reviewState=pending; optionally track a CI-failure streak via ciFailureSignature",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        commitSha: {
          type: "string",
          example: "abc123def456",
          description:
            "Current head commit SHA. When provided and it differs from the record's stored commitSha, reviewState resets to pending and commitSha is updated. When it matches, reviewState is left untouched (no-op patch cycle). When omitted, reviewState unconditionally resets to pending (legacy behavior).",
        },
        ciFailureSignature: {
          type: "string",
          example: "npm-test-failed-foo.unit.test.ts",
          description:
            "Signature identifying the current CI failure (e.g. which check + which test). When it matches the record's stored lastCiFailureSignature, consecutiveCiFailureCount increments; when it differs (or none is stored), the count resets to 1 and the new signature is stored. Crossing CI_FAILURE_BLOCK_THRESHOLD (3) auto-sets blocked:true plus a descriptive blockedReason. When omitted (e.g. merge-conflict/review-fix patch calls unrelated to CI), both fields are left untouched.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/patch",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_release",
    description: "Release a claim (reviewState=pending, claimedBy cleared)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/release",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_skip",
    description:
      "Record a skip — increments skipCount, auto-blocks at threshold",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        reason: {
          type: "string",
          example: "dev-task:deferred:unmet-hidden-requirement",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/skip",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_reset",
    description:
      "Reset skip tracking — skipCount back to 0; also clears blocked/blockedReason if the PR was blocked by the skip mechanism",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/skip/reset",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_unblock",
    description:
      "Unblock a blocked PR — atomically resets blocked, blockedReason, blockedHeadSha, skip tracking and the CI-failure streak",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/unblock",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_findings",
    description:
      "Append a review/patch finding to a PR — source:'patch' may only submit disposition:'rejected'",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        ref: {
          type: "string",
          example: "src/foo.ts:42",
          description: "Identifier for the finding (e.g. file:line or a slug).",
        },
        disposition: {
          type: "string",
          enum: ["resolved", "superseded", "rejected"],
          example: "resolved",
          description:
            "Triage outcome. source:'patch' may only submit 'rejected' — server-enforced (400 otherwise); source:'review' may submit any value.",
        },
        source: {
          type: "string",
          enum: ["review", "patch"],
          example: "review",
          description: "Which pipeline phase is recording this finding.",
        },
        evidence: {
          type: "string",
          example: "Fixed the null check in the follow-up commit.",
        },
        at: {
          type: "string",
          example: "2026-08-17T12:00:00.000Z",
          description:
            "ISO timestamp of when the finding was triaged. Defaults to the current time when omitted.",
        },
        agentId: {
          type: "string",
          example: "agent-abc123",
          description: "Agent instance that triaged this finding.",
        },
      },
      required: ["id", "ref", "disposition", "source", "evidence"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/findings",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_gate",
    description:
      "Record a required-dispatch gate outcome for a review run — report mode writes only an event; enforce mode also applies withdraw/block transitions",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        phase: {
          type: "string",
          enum: ["review", "dev-task"],
          example: "review",
          description: "The gated phase whose run this outcome is for.",
        },
        outcome: {
          type: "string",
          enum: ["pass", "miss", "exempt"],
          example: "miss",
          description:
            "`pass` (every required dispatch ran), `miss` (one or more did not) or `exempt` (the run ended in an early exit before producing a review or PR).",
        },
        missing: {
          type: "array",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 200,
          },
          maxItems: 20,
          default: [],
          example: ["shipwright:code-reviewer"],
          description:
            "Required dispatch types the run did not make. Non-empty on a `miss`, empty otherwise.",
        },
        mode: {
          type: "string",
          enum: ["report", "enforce"],
          default: "report",
          example: "report",
          description:
            "Gate mode. `report` (default) appends a gate event and changes no other state. `enforce` also applies the gate transitions (hold, withdraw review, block, clear) in the same transaction.",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          example: "silent",
          description: "Why the run was exempt (e.g. `silent`, a skip reason).",
        },
        runId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          example: "cmrchtve8000bcf0182orcsbb",
          description:
            "Optional id of the run the outcome belongs to. Stored in the gate event's JSON value only; omit it and older records stay valid.",
        },
        statedReasons: {
          type: "array",
          items: {
            type: "object",
            properties: {
              step: {
                type: "string",
                minLength: 1,
                maxLength: 100,
                example: "shipwright:code-reviewer",
                description: "Id of the required step the reason is about.",
              },
              reason: {
                type: "string",
                minLength: 1,
                maxLength: 300,
                description:
                  "Short self-reported reason, already scrubbed of secret patterns by the caller.",
              },
            },
            required: ["step", "reason"],
          },
          maxItems: 20,
          description:
            "Optional self-reported reasons for missed required steps. Distinct from `reason` (why a run was exempt). Stored in the gate event's JSON value only and never changes the gate outcome.",
        },
      },
      required: ["id", "phase", "outcome"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/gate",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_closing_message",
    description:
      "Record a run's closing message as one PullRequestEvent — no other state changes",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        runId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          example: "cmrchtve8000bcf0182orcsbb",
          description: "Id of the loop run whose closing message this is.",
        },
        phase: {
          type: "string",
          minLength: 1,
          maxLength: 50,
          example: "dev-task",
          description: "Phase the run executed (dev-task, review or patch).",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 6000,
          description:
            "The run's final message, already scrubbed of secret patterns and capped by the caller.",
        },
      },
      required: ["id", "runId", "message"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/closing-message",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_events",
    description:
      "Fetch a PR's PullRequestEvent audit trail, ordered by `at` ascending (oldest first)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of events. A malformed cursor is a 400.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs/{id}/events",
    queryParams: ["limit", "cursor"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_ci_results",
    description: "List the CI workflow results recorded for a PR",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs/{id}/ci-results",
    queryParams: [],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_review_passes",
    description: "List a PR's recorded review passes, oldest first",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        commitSha: {
          type: "string",
          example: "9fceb02d",
          description: "Only the pass for this reviewed commit.",
        },
        reviewCycle: {
          type: "string",
          example: "1",
          description: "Only passes stored with this review cycle number.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/prs/{id}/review-passes",
    queryParams: ["commitSha", "reviewCycle"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "prs_review_passes",
    description:
      "Record one review pass: an outcome row per reviewer and a row per finding, in one transaction",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clx0987654321",
        },
        commitSha: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
          description:
            "The reviewed commit. With the PR it keys the pass: re-sending it replaces the pass, a new commit is a new pass. Wins over `reviewCycle` when both are sent.",
        },
        reviewCycle: {
          type: "integer",
          minimum: 0,
          example: 1,
          description:
            "Review cycle number, used as the pass key when `commitSha` is not sent. One of the two is required.",
        },
        verdict: {
          type: "string",
          enum: ["APPROVE", "COMMENT", "REQUEST_CHANGES"],
          example: "COMMENT",
          description: "The verdict the review posted.",
        },
        totalFindings: {
          type: "integer",
          minimum: 0,
          example: 0,
          description: "Findings in the pass after merge and verification.",
        },
        outcomes: {
          type: "array",
          items: {
            $ref: "#/components/schemas/ReviewerOutcomeInput",
          },
          minItems: 1,
          maxItems: 50,
          description:
            "One entry per configured reviewer, including reviewers that returned nothing (all counts 0). A single-reviewer review sends one entry.",
        },
        findings: {
          type: "array",
          items: {
            $ref: "#/components/schemas/ReviewFindingInput",
          },
          maxItems: 500,
          default: [],
          description: "One entry per merged finding, in posting order.",
        },
      },
      required: ["id", "verdict", "totalFindings", "outcomes"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/prs/{id}/review-passes",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "prs_github_review_id",
    description: "Set the posted GitHub review id on an existing review pass",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
        },
        passKey: {
          type: "string",
          minLength: 1,
          example: "commit:9fceb02d",
          description:
            "The pass key (`commit:<sha>` or `cycle:<n>`), URL-encoded.",
        },
        githubReviewId: {
          type: "string",
          minLength: 1,
          example: "2500012345",
          description: "GitHub review id.",
        },
      },
      required: ["id", "passKey", "githubReviewId"],
      additionalProperties: false,
    },
    method: "PUT",
    pathTemplate: "/prs/{id}/review-passes/{passKey}/github-review-id",
    queryParams: [],
    pathParams: ["id", "passKey"],
    hasBody: true,
  },
  {
    name: "sessions_list",
    description: "List sessions",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: ["waiting", "active", "closed", "empty", "archived", "all"],
          example: "waiting",
          description:
            "Omitted: archived===false AND state!=='closed'. A named state (waiting/active/closed/empty) matches rollup.state alone (not additionally archived-filtered). 'archived': archived===true (rollup state ignored). 'all': no filtering.",
        },
        sort: {
          type: "string",
          enum: ["waitingSince", "lastActivityAt", "createdAt"],
          example: "waitingSince",
          description:
            "'waitingSince': waiting sessions first (oldest waitingSince first), then non-waiting sessions by lastActivityAt desc. 'createdAt': all sessions by createdAt desc (newest first). Default (or 'lastActivityAt'): all sessions by lastActivityAt desc, nulls last.",
        },
        agentId: {
          type: "string",
          example: "agent-id-123",
          description:
            "Only sessions whose rollup.agentIds includes this agent.",
        },
        repo: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org/repo",
          description:
            "Only sessions whose rollup.repos includes any of the given repo(s). Repeatable (?repo=a&repo=b).",
        },
        org: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org",
          description:
            "Only sessions with a repo whose `org/repo` string starts with `<org>/`. Repeatable — pass `?org=` multiple times to match any of several orgs (e.g. `?org=a&org=b`).",
        },
        repos: {
          type: "string",
          example: "org/a,org/b",
          description:
            "Admin tokens only: comma-separated repos. A session is returned only when it has at least one task and every task repo is in this set; an empty value returns no sessions; absent is unrestricted. Ignored for agent tokens (their own scope wins).",
        },
        q: {
          type: "string",
          example: "launch",
          description:
            "Case-insensitive substring match against slug OR title.",
        },
        owner: {
          type: "string",
          example: "a@example.com",
          description:
            "Only sessions owned by the principal this email resolves to (matched on ownerId). An email with no matching principal matches nothing.",
        },
        ownerId: {
          type: "string",
          example: "cmember123",
          description:
            "ACM-3.3: only sessions whose ownerId (AccountMember.id or Agent.id) equals this exactly.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: restrict to one account's sessions. Omitted: every account's sessions, each labeled by `accountId`. Ignored for agent tokens, which are pinned to their own account.",
        },
        limit: {
          type: "string",
          example: "50",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of sessions. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/sessions",
    queryParams: [
      "state",
      "sort",
      "agentId",
      "repo",
      "org",
      "repos",
      "q",
      "owner",
      "ownerId",
      "accountId",
      "limit",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "sessions_get",
    description: "Get a session by slug",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          example: "shipwright-may-launch",
        },
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
        },
      },
      required: ["slug"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/sessions/{slug}",
    queryParams: ["accountId"],
    pathParams: ["slug"],
    hasBody: false,
  },
  {
    name: "sessions_update",
    description: "Update a session (owner, homeRepo)",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          example: "shipwright-may-launch",
        },
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
        },
        owner: {
          type: ["string", "null"],
          example: "dev@example.com",
          description:
            "Owner email, resolved to ownerId/ownerType and not stored. Omitted: untouched. A string: sets the principal when it resolves (an unmatched email changes nothing). null: clears.",
        },
        ownerId: {
          type: ["string", "null"],
          example: "cm0member0001",
          description:
            "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Wins over an `owner` email when both are sent.",
        },
        ownerType: {
          type: ["string", "null"],
          enum: ["user", "agent", null],
          example: "user",
          description: "ACM-3.1: kind of principal `ownerId` names.",
        },
        homeRepo: {
          type: ["string", "null"],
          example: "org/repo",
          description:
            "Owner email, resolved to ownerId/ownerType and not stored. Omitted: untouched. A string: sets the principal when it resolves (an unmatched email changes nothing). null: clears.",
        },
      },
      required: ["slug"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/sessions/{slug}",
    queryParams: ["accountId"],
    pathParams: ["slug"],
    hasBody: true,
  },
  {
    name: "sessions_scope",
    description: "Scope preflight for a list of repos",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          anyOf: [
            {
              type: "string",
            },
            {
              type: "array",
              items: {
                type: "string",
              },
            },
          ],
          example: "org/repo",
          description:
            "A repo (org/repo) to check. Repeatable (?repo=a&repo=b).",
        },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/sessions/preflight/scope",
    queryParams: ["repo"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "sessions_lock",
    description: "Acquire the session planning lock",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          example: "shipwright-may-launch",
        },
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
        },
        holder: {
          type: "string",
          minLength: 1,
          example: "agent-1",
          description:
            "Who holds the lock. Defaults to the calling token's agent id (or 'admin' for admin tokens). Release must name the same holder.",
        },
      },
      required: ["slug"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/sessions/{slug}/lock",
    queryParams: ["accountId"],
    pathParams: ["slug"],
    hasBody: true,
  },
  {
    name: "sessions_lock",
    description: "Release the session planning lock",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          example: "shipwright-may-launch",
        },
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
        },
        holder: {
          type: "string",
          minLength: 1,
          example: "agent-1",
          description:
            "Who holds the lock. Defaults to the calling token's agent id (or 'admin' for admin tokens). Release must name the same holder.",
        },
      },
      required: ["slug"],
      additionalProperties: false,
    },
    method: "DELETE",
    pathTemplate: "/sessions/{slug}/lock",
    queryParams: ["accountId"],
    pathParams: ["slug"],
    hasBody: true,
  },
  {
    name: "sessions_plan",
    description:
      "Write a session's plan document, tasks and planned specs atomically",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          example: "shipwright-may-launch",
        },
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
        },
        plan: {
          $ref: "#/components/schemas/SessionPlanDocument",
        },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                minLength: 1,
                example: "Implement feature X",
              },
              status: {
                type: "string",
                minLength: 1,
                example: "pending",
              },
              repo: {
                type: ["string", "null"],
                example: "org/repo",
              },
              pr: {
                example: 42,
                description:
                  'PR number. Accepts a positive integer, an integer string (`"42"`), or a github.com pull-request URL (`https://github.com/<owner>/<repo>/pull/<n>`); stored as the integer. Any other value is rejected with 400 by the handler (not the schema, so the error message names the accepted forms).',
              },
            },
            additionalProperties: {},
          },
          maxItems: 500,
          description:
            "Tasks to create, same shape and validation as POST /tasks/bulk (at most 500). Each is stamped with the session, `planDocumentId` and `originRef` (both the plan document id) and `originKind: document`; a task's own `session` must be absent or equal the slug. A task's `owner`, `ownerId` and `ownerType` are accepted and ignored: a task's owner is its session's. A task may carry `specNumber` (the number of a spec in `specs`; resolved to `specDocumentId` and not stored) instead of `specDocumentId`.",
        },
        specs: {
          type: "array",
          items: {
            type: "integer",
            exclusiveMinimum: 0,
          },
          example: [1, 2],
          description:
            "Spec numbers in this session this plan covers. Each must be registered and referenced by a task (via `specNumber` or `specDocumentId`) — that reference is what makes a spec `planned` (derived, nothing is stamped on the spec). An unregistered number, or a number no task references, is a 400 and rolls back the whole write.",
        },
        holder: {
          type: "string",
          minLength: 1,
          example: "agent-1",
          description:
            "Planning-lock identity. Defaults to the calling token's agent id (or 'admin'). A live lock held by anyone else is a 409. When sent explicitly, the lock is released on success (no-op if free or expired) and left held on failure.",
        },
        closes: {
          type: ["object", "null"],
          properties: {
            taskId: {
              type: "string",
              minLength: 1,
              example: "ini-1",
            },
          },
          required: ["taskId"],
          description:
            "Close the initiative/idea/prd task this plan answers, in the same transaction: an open one becomes `done` with `source` = the plan path and `planDocumentId` set; an already-closed one only gets `planDocumentId` linked. A missing task, a `dev` task or a task outside an agent token's repo scope is left alone (never an error).",
        },
      },
      required: ["slug", "plan", "tasks"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/sessions/{slug}/plan",
    queryParams: ["accountId"],
    pathParams: ["slug"],
    hasBody: true,
  },
  {
    name: "documents_list",
    description: "List planning documents",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "string",
          example: "shipwright-may-launch",
        },
        kind: {
          type: "string",
          enum: ["spec", "plan"],
          example: "spec",
        },
        planned: {
          type: "string",
          enum: ["true", "false"],
          example: "false",
          description:
            "Derived from tasks: `false` returns specs no task references (via `specDocumentId`) whose PR is not `closed`; `true` returns specs a task references.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: narrow to one account. Ignored for agent tokens.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/documents",
    queryParams: ["session", "kind", "planned", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "documents_create",
    description: "Register a planning document",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acme-a",
          description:
            "Admin tokens only: the account to write to. When omitted, the deployment's only account, else the one account every repo involved resolves to; otherwise a 422 (or a 503 when the account lookup fails) listing the choices. Ignored for agent tokens, which always write to their own account.",
        },
        session: {
          type: "string",
          example: "shipwright-may-launch",
        },
        kind: {
          type: "string",
          enum: ["spec", "plan"],
          example: "spec",
        },
        number: {
          type: "integer",
          exclusiveMinimum: 0,
          example: 2,
          description:
            "Required for specs; plans are always number 1 (omit it or send 1).",
        },
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Home repo (org/repo) the file lives in. Agent tokens: must be in the token's repo scope (else 403).",
        },
        path: {
          type: "string",
          example: "planning/shipwright-may-launch/SPEC-0002.md",
        },
        owner: {
          type: ["string", "null"],
          example: "dev@example.com",
          description:
            "Resolved to the session's ownerId when it has none (first one wins); the email is not stored.",
        },
        ownerId: {
          type: ["string", "null"],
          example: "cm0member0001",
          description:
            "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Wins over an `owner` email when both are sent.",
        },
        ownerType: {
          type: ["string", "null"],
          enum: ["user", "agent", null],
          example: "user",
          description: "ACM-3.1: kind of principal `ownerId` names.",
        },
        repos: {
          type: "array",
          items: {
            type: "string",
          },
          example: ["org/repo", "org/other"],
        },
        prUrl: {
          type: ["string", "null"],
          example: "https://github.com/org/repo/pull/12",
        },
        originTaskId: {
          type: ["string", "null"],
          example: null,
          description:
            "Specs only: the initiative/idea/prd task this spec answers. When set, an open task is closed (`done`, `source` = the spec path) and gets `specDocumentId` linked; an already-closed one is only linked; a `dev` task or missing task is left alone.",
        },
        pluginVersion: {
          type: ["string", "null"],
          minLength: 1,
          example: "1.42.0",
          description:
            "Version of the Shipwright plugin that wrote the document. First stamp wins: once a document has any stamp, later registrations never change it. Null for documents from older plugins.",
        },
        model: {
          type: ["string", "null"],
          minLength: 1,
          example: "claude-opus-5-5",
          description:
            "Model that wrote the document (see `pluginVersion` for the first-write-wins rule).",
        },
        ranBy: {
          type: ["string", "null"],
          enum: ["person", "agent_with_person", "agent_autonomous", null],
          example: "person",
          description:
            "Who ran the planning session: `person`, `agent_with_person` or `agent_autonomous` (see `pluginVersion` for the first-write-wins rule).",
        },
      },
      required: ["session", "kind", "repo", "path"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/documents",
    queryParams: ["accountId"],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "documents_update",
    description: "Update a planning document",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "clxdoc1234567890",
        },
        prUrl: {
          type: ["string", "null"],
          example: null,
        },
        ownerId: {
          description:
            "ACM-8.6: accepted and ignored — a document's owner is its session's.",
        },
        ownerType: {
          description: "ACM-8.6: accepted and ignored (see `ownerId`).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/documents/{id}",
    queryParams: [],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "verification-checks_summary",
    description:
      "Count verification checks by check name and status over a range",
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description:
            "ISO timestamp, inclusive lower bound on `at`. Required.",
        },
        to: {
          type: "string",
          example: "2026-12-08T00:00:00.000Z",
          description:
            "ISO timestamp, exclusive upper bound on `at`. Required; must be later than `from`.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/verification-checks/summary",
    queryParams: ["from", "to", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "verification-checks_list",
    description:
      "List verification checks for a task, a PR, a repo+checkName pair, or a time window",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          example: "clx1234567890",
          description:
            "Selects task mode. Exactly one of ?taskId=, ?prId=, (?repo=+?checkName=) or ?since= is required.",
        },
        prId: {
          type: "string",
          example: "clx0987654321",
        },
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Selects repo+checkName mode (LVB-4.4) — paired with ?checkName=, both required together. Returns history for this repo+check across ALL tasks/PRs, ordered by `at` DESCENDING (most recent first) — a deliberate deviation from the taskId/prId modes' ascending order, so a caller can walk backward from the most recent outcome to detect a consecutive skipped/timed_out streak.",
        },
        checkName: {
          type: "string",
          example: "unit",
          description:
            "Paired with ?repo= — supplying only one of the pair is 400.",
        },
        since: {
          type: "string",
          example: "2026-01-01T00:00:00.000Z",
          description:
            "Selects window mode: every check whose `at` is at or after this ISO timestamp, across all tasks and PRs in scope, ordered by `at` ascending (oldest first). Exclusive with the other modes; malformed is 400.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of verification checks. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/verification-checks",
    queryParams: [
      "taskId",
      "prId",
      "repo",
      "checkName",
      "since",
      "limit",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "verification-checks_create",
    description: "Record a single per-check verification outcome",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          example: "clx1234567890",
          description:
            "Exactly one of taskId/prId is required — supplying neither or both is 400.",
        },
        prId: {
          type: "string",
          example: "clx0987654321",
        },
        repo: {
          type: "string",
          example: "org/repo",
        },
        checkName: {
          type: "string",
          example: "unit",
          description:
            "Free-form check name — 'install', 'lint', 'typecheck', 'unit', 'integration', etc.",
        },
        status: {
          type: "string",
          enum: ["ran_passed", "ran_failed", "skipped", "timed_out"],
          example: "ran_passed",
        },
        reasonCategory: {
          type: "string",
          enum: [
            "check_timeout",
            "install_timeout",
            "resource_limit",
            "missing_tool",
            "missing_secret",
            "missing_dependency",
            "not_configured",
            "learned_skip",
          ],
          example: "missing_tool",
          description:
            "Only valid alongside status: 'skipped' or 'timed_out'. A status:'ran_failed' (or 'ran_passed') request supplying this is 400.",
        },
        learnedFromCategory: {
          type: "string",
          enum: [
            "check_timeout",
            "install_timeout",
            "resource_limit",
            "missing_tool",
            "missing_secret",
            "missing_dependency",
            "not_configured",
            "learned_skip",
          ],
          example: "missing_tool",
          description:
            "Only valid alongside reasonCategory: 'learned_skip', and must not itself be 'learned_skip'.",
        },
        durationMs: {
          type: "integer",
          example: 4200,
        },
        at: {
          type: "string",
          example: "2026-09-24T12:00:00.000Z",
          description:
            "ISO timestamp of when the check completed. Defaults to the current time when omitted.",
        },
      },
      required: ["repo", "checkName", "status"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/verification-checks",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "coverage-snapshots_list",
    description: "List coverage snapshots, newest first",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only snapshots for this repo.",
        },
        since: {
          type: "string",
          example: "2026-11-01T00:00:00.000Z",
          description: "ISO timestamp; only snapshots measured at or after it.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of snapshots. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/coverage-snapshots",
    queryParams: ["repo", "since", "limit", "accountId", "cursor"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "coverage-snapshots_create",
    description: "Record (upsert) a coverage snapshot for a commit",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Repository in `owner/repo` form — anything else is 400.",
        },
        branch: {
          type: "string",
          example: "main",
        },
        commitSha: {
          type: "string",
          example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
          description:
            "Commit the coverage was measured at. (accountId, repo, commitSha) is unique — a repeat POST updates the row.",
        },
        linesCovered: {
          type: "integer",
          example: 820,
          description: "Must be >= 0 and <= linesTotal.",
        },
        linesTotal: {
          type: "integer",
          example: 1000,
          description: "Must be > 0.",
        },
        branchesCovered: {
          type: "integer",
          example: 40,
        },
        branchesTotal: {
          type: "integer",
          example: 50,
          description:
            "Optional; branchesCovered/branchesTotal must be given together with covered <= total.",
        },
        functionsCovered: {
          type: "integer",
          example: 90,
        },
        functionsTotal: {
          type: "integer",
          example: 100,
          description:
            "Optional; functionsCovered/functionsTotal must be given together with covered <= total.",
        },
        tool: {
          type: "string",
          example: "bun",
          description:
            "Tool that produced the measurement (bun, c8, nyc, ...).",
        },
        runUrl: {
          type: "string",
          example: "https://github.com/org/repo/actions/runs/1",
        },
        measuredAt: {
          type: "string",
          example: "2026-11-17T12:00:00.000Z",
          description:
            "ISO timestamp of the measurement. Defaults to the current time.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: the account to stamp the snapshot with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens, which always write to their own account.",
        },
      },
      required: [
        "repo",
        "branch",
        "commitSha",
        "linesCovered",
        "linesTotal",
        "tool",
      ],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/coverage-snapshots",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "coverage-snapshots_latest",
    description: "Latest coverage snapshot per repo",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/coverage-snapshots/latest",
    queryParams: ["accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "block-episodes_list",
    description: "List block episodes, newest first",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only episodes for this repo.",
        },
        from: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description: "ISO timestamp; only episodes started at or after it.",
        },
        to: {
          type: "string",
          example: "2026-12-08T00:00:00.000Z",
          description: "ISO timestamp; only episodes started at or before it.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        reasonCode: {
          type: "string",
          example: "main_red",
        },
        resolver: {
          type: "string",
          example: "human",
          description: "human | automation | either | unknown",
        },
        state: {
          type: "string",
          example: "open",
          description: "`open` or `closed`.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records (default 50, max 500).",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of block episodes. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/block-episodes",
    queryParams: [
      "repo",
      "from",
      "to",
      "accountId",
      "reasonCode",
      "resolver",
      "state",
      "limit",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "block-episodes_summary",
    description: "Summarise block episodes by reason code and by resolver",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only episodes for this repo.",
        },
        from: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description: "ISO timestamp; only episodes started at or after it.",
        },
        to: {
          type: "string",
          example: "2026-12-08T00:00:00.000Z",
          description: "ISO timestamp; only episodes started at or before it.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/block-episodes/summary",
    queryParams: ["repo", "from", "to", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "task-summaries_edited_after_planning",
    description: "Count tasks edited after planning",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only tasks of this repo.",
        },
        planDocumentId: {
          type: "string",
          example: "clx0plan",
          description:
            "Only tasks stamped with this plan document (Task.planDocumentId).",
        },
        from: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description: "ISO timestamp; only edits made at or after it.",
        },
        to: {
          type: "string",
          example: "2026-12-08T00:00:00.000Z",
          description: "ISO timestamp; only edits made at or before it.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/task-summaries/edited-after-planning",
    queryParams: ["repo", "planDocumentId", "from", "to", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "readiness-snapshots_list",
    description: "List readiness snapshots, newest first",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only snapshots for this repo.",
        },
        since: {
          type: "string",
          example: "2026-11-01T00:00:00.000Z",
          description: "ISO timestamp; only snapshots measured at or after it.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of snapshots. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/readiness-snapshots",
    queryParams: ["repo", "since", "limit", "accountId", "cursor"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "readiness-snapshots_create",
    description: "Record (upsert) a readiness snapshot for a commit",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Repository in `owner/repo` form — anything else is 400.",
        },
        commitSha: {
          type: "string",
          example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
          description:
            "Commit the repo was scored at. (accountId, repo, commitSha) is unique — a repeat POST updates the row.",
        },
        level: {
          type: "integer",
          example: 3,
          description: "Integer 0-5; anything else is 400.",
        },
        passing: {
          type: "integer",
          example: 17,
          description: "Count of passing checks; must be >= 0.",
        },
        failing: {
          type: "integer",
          example: 5,
          description: "Count of failing checks; must be >= 0.",
        },
        checks: {
          type: "array",
          items: {
            $ref: "#/components/schemas/ReadinessCheckResult",
          },
          description:
            "Per-check results. Each entry needs `id`, integer `level` 1-5, `result` (`pass` | `fail` | `n/a` | `unknown`) and `owner`, plus optional `reason`, `lastResult` and `unknownSince`; a malformed entry is 400.",
        },
        catalogueVersion: {
          type: "string",
          example: "1",
        },
        measuredAt: {
          type: "string",
          example: "2026-11-28T06:00:00.000Z",
          description:
            "ISO timestamp of the measurement. Defaults to the current time.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: the account to stamp the snapshot with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens, which always write to their own account.",
        },
      },
      required: [
        "repo",
        "commitSha",
        "level",
        "passing",
        "failing",
        "checks",
        "catalogueVersion",
      ],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/readiness-snapshots",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "readiness-snapshots_latest",
    description: "Latest readiness snapshot per repo",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Only this repo's newest snapshot. An out-of-scope repo is 403 for agent tokens.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/readiness-snapshots/latest",
    queryParams: ["repo", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "readiness_summary",
    description: "Fleet agent-readiness summary",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        changeWindowDays: {
          type: "string",
          enum: ["1", "7", "30", "90"],
          example: "30",
          description:
            "Window for every `levelChange`: the current level is compared with the newest agent-readiness run finished at or before now minus this many days. One of 1, 7, 30 or 90; default 30. Any other value is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/readiness/summary",
    queryParams: ["accountId", "changeWindowDays"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "readiness_catalogue",
    description: "Agent-readiness catalogue",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/readiness/catalogue",
    queryParams: [],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "ci-results_list",
    description: "List CI workflow results",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only results for this repo.",
        },
        workflowName: {
          type: "string",
          example: "CI",
          description: "Only results for this workflow name.",
        },
        phase: {
          type: "string",
          enum: ["pre_merge", "post_merge"],
          example: "post_merge",
          description: "Only `pre_merge` or only `post_merge` results.",
        },
        since: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description:
            "ISO timestamp; only results first stored at or after it (`createdAt`).",
        },
        until: {
          type: "string",
          example: "2026-12-10T00:00:00.000Z",
          description:
            "ISO timestamp; only results first stored before it (`createdAt`).",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        verdict: {
          type: "string",
          enum: ["flake", "real", "unknown"],
          example: "flake",
          description: "Only results with this verdict.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max results to return (default 50, at most 200).",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of results. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/ci-results",
    queryParams: [
      "repo",
      "workflowName",
      "phase",
      "since",
      "until",
      "accountId",
      "verdict",
      "limit",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "ci-results_summary",
    description: "CI flake summary by workflow name and phase",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only results for this repo.",
        },
        workflowName: {
          type: "string",
          example: "CI",
          description: "Only results for this workflow name.",
        },
        phase: {
          type: "string",
          enum: ["pre_merge", "post_merge"],
          example: "post_merge",
          description: "Only `pre_merge` or only `post_merge` results.",
        },
        since: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description:
            "ISO timestamp; only results first stored at or after it (`createdAt`).",
        },
        until: {
          type: "string",
          example: "2026-12-10T00:00:00.000Z",
          description:
            "ISO timestamp; only results first stored before it (`createdAt`).",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/ci-results/summary",
    queryParams: [
      "repo",
      "workflowName",
      "phase",
      "since",
      "until",
      "accountId",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "review-findings_list",
    description: "List review findings, oldest first, for export",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only findings for this repo.",
        },
        from: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description: "ISO timestamp; only findings created at or after it.",
        },
        to: {
          type: "string",
          example: "2026-12-08T00:00:00.000Z",
          description: "ISO timestamp; only findings created before it.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        limit: {
          type: "string",
          example: "100",
          description: "Max findings per page (default 100, at most 500).",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of review findings. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/review-findings",
    queryParams: ["repo", "from", "to", "accountId", "limit", "cursor"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "review-passes_summary",
    description: "Review-pass summary by reviewer type",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          example: "org/repo",
          description: "Only passes for this repo.",
        },
        since: {
          type: "string",
          example: "2026-12-01T00:00:00.000Z",
          description:
            "ISO timestamp; only rows first stored at or after it (`createdAt`).",
        },
        until: {
          type: "string",
          example: "2026-12-10T00:00:00.000Z",
          description:
            "ISO timestamp; only rows first stored before it (`createdAt`).",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/review-passes/summary",
    queryParams: ["repo", "since", "until", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "cron-runs_list",
    description: "List cron runs, newest first",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "error-patrol",
        },
        repo: {
          type: "string",
          example: "org/repo",
        },
        includeDetail: {
          type: "string",
          example: "true",
          description: "`true` to include `machineState` on each run.",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of runs. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/cron-runs",
    queryParams: [
      "cronId",
      "repo",
      "includeDetail",
      "limit",
      "accountId",
      "cursor",
    ],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "cron-runs_create",
    description: "Append a per-repo cron run record",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "error-patrol",
        },
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Repository in `owner/repo` form — anything else is 400.",
        },
        taskId: {
          type: ["string", "null"],
          example: "SC-2026-11-27-1",
          description: "The SC task that ran the cron.",
        },
        scheduledFor: {
          type: ["string", "null"],
          example: "2026-11-27T06:00:00.000Z",
          description: "ISO timestamp of the trigger slot.",
        },
        startedAt: {
          type: "string",
          example: "2026-11-27T06:00:05.000Z",
        },
        finishedAt: {
          type: "string",
          example: "2026-11-27T06:04:00.000Z",
        },
        commitSha: {
          type: "string",
          example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
          description: "Commit of the repo the run observed.",
        },
        outcome: {
          type: "string",
          enum: ["ok", "no_op", "failed"],
        },
        metrics: {
          type: "object",
          additionalProperties: {},
          example: {
            scanned: 12,
            auto: 2,
            review: 1,
            plan: 0,
          },
          description:
            "Object of finite numbers (else 400). `auto` / `review` / `plan`, when present, must be non-negative integers.",
        },
        machineState: {
          type: ["object", "null"],
          additionalProperties: {},
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: the account to stamp the run with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens.",
        },
      },
      required: [
        "cronId",
        "repo",
        "startedAt",
        "finishedAt",
        "commitSha",
        "outcome",
        "metrics",
      ],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/cron-runs",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "cron-runs_latest",
    description: "Latest successful run for a cron + repo",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "error-patrol",
        },
        repo: {
          type: "string",
          example: "org/repo",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: ["cronId", "repo"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/cron-runs/latest",
    queryParams: ["cronId", "repo", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "cron-runs_latest_by_repo",
    description: "Latest run per repo for a cron",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "error-patrol",
        },
        repos: {
          type: "string",
          example: "org/a,org/b",
          description:
            "Comma-separated `owner/repo` filter (max 500). Omit for the caller's repos — at most 500 are returned (first by repo name), so pass `repos` to page larger sets.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
      },
      required: ["cronId"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/cron-runs/latest-by-repo",
    queryParams: ["cronId", "repos", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "patrol-findings_batch",
    description: "Batch-upsert patrol findings for one cron + repo",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "duplication-patrol",
        },
        repo: {
          type: "string",
          example: "org/repo",
          description:
            "Repository in `owner/repo` form — anything else is 400.",
        },
        observedAt: {
          type: "string",
          example: "2026-11-27T06:00:00.000Z",
          description:
            "ISO timestamp of the scan (default: now). A finding whose `lastSeen` is already >= this is treated as a replay and left unchanged, which makes retries idempotent.",
        },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              fingerprint: {
                type: "string",
                example: "dup-3f9a1c",
              },
              status: {
                type: "string",
                enum: [
                  "tracking",
                  "ready_to_propose",
                  "open",
                  "resolved",
                  "suppressed",
                ],
              },
              detail: {
                type: ["object", "null"],
                additionalProperties: {},
              },
              taskId: {
                type: ["string", "null"],
              },
            },
            required: ["fingerprint", "status"],
          },
          description: "At most 500 findings; fingerprints unique.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "Admin tokens only: the account to stamp the rows with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens.",
        },
      },
      required: ["cronId", "repo", "findings"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/patrol-findings/batch",
    queryParams: [],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "patrol-findings_list",
    description: "List patrol findings, most recently seen first",
    inputSchema: {
      type: "object",
      properties: {
        cronId: {
          type: "string",
          example: "duplication-patrol",
        },
        repo: {
          type: "string",
          example: "org/repo",
        },
        status: {
          type: "string",
          example: "tracking",
        },
        limit: {
          type: "string",
          example: "50",
          description: "Max records to return",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description: "Admin tokens only: narrow to one account.",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of findings. A malformed cursor is a 400.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/patrol-findings",
    queryParams: ["cronId", "repo", "status", "limit", "accountId", "cursor"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "system-crons_list",
    description: "List system-cron definitions",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "string",
          enum: ["true", "false"],
          example: "true",
          description: "Only definitions with this enabled state.",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "One account: every built-in resolved for it plus its custom crons. Omitted (admin token): every account that has at least one stored row. Ignored for agent tokens (always their own account).",
        },
      },
      required: [],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/system-crons",
    queryParams: ["enabled", "accountId"],
    pathParams: [],
    hasBody: false,
  },
  {
    name: "system-crons_create",
    description: "Create a system-cron definition — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
        id: {
          type: "string",
          example: "dep-audit",
        },
        name: {
          type: "string",
          example: "Dependency audit",
        },
        schedule: {
          type: "string",
          example: "0 9 * * 1",
        },
        timezone: {
          type: "string",
          example: "UTC",
          description:
            'Optional; only the literal "UTC" is accepted (else 422).',
        },
        enabled: {
          type: "boolean",
          example: true,
          description: "Defaults to true.",
        },
        titleTemplate: {
          type: "string",
          example: "Dependency audit: {repo}",
        },
        descriptionTemplate: {
          type: "string",
          example: "Audit {repo}'s dependencies.",
        },
        repoScope: {
          type: "string",
          enum: ["all", "selected"],
          example: "all",
          description: "Defaults to 'all'.",
        },
        repos: {
          type: "array",
          items: {
            type: "string",
          },
          example: ["acme/widgets"],
          description:
            "org/repo list; required non-empty when repoScope is 'selected', ignored when 'all'. De-duplicated; capped at 500.",
        },
      },
      required: [
        "id",
        "name",
        "schedule",
        "titleTemplate",
        "descriptionTemplate",
      ],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/system-crons",
    queryParams: ["accountId"],
    pathParams: [],
    hasBody: true,
  },
  {
    name: "system-crons_update",
    description: "Update a system-cron definition — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
        name: {
          type: "string",
          description: "Custom definitions only; 422 for platform default ids.",
        },
        schedule: {
          type: "string",
          description: "Custom definitions only; 422 for platform default ids.",
        },
        timezone: {
          type: "string",
          description:
            'Never editable: 422 for platform default ids; for custom ids only the literal "UTC" is accepted.',
        },
        titleTemplate: {
          type: "string",
          description: "Custom definitions only; 422 for platform default ids.",
        },
        descriptionTemplate: {
          type: "string",
          description: "Custom definitions only; 422 for platform default ids.",
        },
        repoScope: {
          type: "string",
          enum: ["all", "selected"],
        },
        repos: {
          type: "array",
          items: {
            type: "string",
          },
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "PATCH",
    pathTemplate: "/system-crons/{id}",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "system-crons_delete",
    description: "Delete a custom system-cron definition — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "DELETE",
    pathTemplate: "/system-crons/{id}",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "system-crons_enable",
    description: "Enable a system-cron definition — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/system-crons/{id}/enable",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "system-crons_disable",
    description: "Disable a system-cron definition — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/system-crons/{id}/disable",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "system-crons_fire",
    description: "Fire one slot of a system cron, exactly once — admin-only",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
        scheduledFor: {
          type: "string",
          example: "2026-11-14T09:00:00Z",
          description:
            "The slot being fired — ISO-8601 with an explicit timezone (`Z` or `±HH:MM`), truncated to whole seconds. Together with the cron id this is the idempotency key.",
        },
        repos: {
          type: "array",
          items: {
            type: "string",
          },
          maxItems: 500,
          example: ["org/repo-a", "org/repo-b"],
          description:
            "One task is created per distinct org/repo (max 500). An empty list is allowed: it claims the slot with `taskCount` 0 and creates no task.",
        },
      },
      required: ["id", "scheduledFor", "repos"],
      additionalProperties: false,
    },
    method: "POST",
    pathTemplate: "/system-crons/{id}/fire",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: true,
  },
  {
    name: "system-crons_last_trigger",
    description: "Most recent claimed slot of a system cron",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/system-crons/{id}/last-trigger",
    queryParams: ["accountId"],
    pathParams: ["id"],
    hasBody: false,
  },
  {
    name: "system-crons_triggers",
    description: "Recent claimed slots of a system cron",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          example: "dep-audit",
        },
        accountId: {
          type: "string",
          example: "acct_123",
          description:
            "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 5,
          example: 5,
          description: "Max triggers to return (1-50, default 5).",
        },
        cursor: {
          type: "string",
          description:
            "Opaque cursor from a previous response's `nextCursor`. Returns the next page of triggers. A malformed cursor is a 400.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    method: "GET",
    pathTemplate: "/system-crons/{id}/triggers",
    queryParams: ["accountId", "limit", "cursor"],
    pathParams: ["id"],
    hasBody: false,
  },
];
