---
name: research
description: Load relevant project docs and web research for a given task
---

# Research: the arguments the user gave

Load task-relevant documentation and research context using an isolated sub-agent. All reasoning happens in the sub-agent — only the distilled result enters this session.

## Step 1: Detect Docs Directory

Check for a documentation directory in the project root:

1. `Glob` for `docs/` — most common convention
2. If not found, check `documentation/`
3. If not found, check `doc/`

Also note whether `AGENTS.md` exists at project root.

If no docs directory exists, inform the user and offer web-only research:

```
No docs/ directory found in this project.
Running web-only research for: the arguments the user gave
```

## Step 2: Launch Research Agent

Spawn the `researcher` agent via the `spawn_agent` tool (this skill instructs you to spawn the agent, so the tool accepts the call; begin its `message` with the qualified `$shipwright:<name>` mention of the agent type, with no mention for `general-purpose`, and accept a leading `$` on a configured type; set `model` to a slug, where a tier name is looked up in the Model tiers section of AGENTS.md and a slug passes through; for parallel fan-out make several `spawn_agent` calls in one turn) with ``wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result)`. Pass a prompt that includes:

1. **The task:** `the arguments the user gave`
2. **The docs directory path** (if found)
3. **Project name** (from `package.json` name field, or the current directory name)

Provide a clear, complete prompt — the agent has no prior context.

Example agent prompt:
```
Research the following task for this project:

Task: the arguments the user gave
Project: {project name}
Docs directory: {docs path, or "none — web search only"}

Follow your standard workflow: discover docs, select relevant ones,
assess gaps, web search if needed, and return distilled results.

In addition to docs, search the codebase for:

1. REUSE PATTERNS — Find existing implementations similar to this task.
   Identify functions, utilities, or abstractions that can be reused
   rather than reimplemented. Search for related file paths, function
   names, or patterns near the Technical Details files.

2. ANTI-PATTERNS — Scan recent code (git log --oneline -10 to identify
   active files, then read them) for patterns to avoid: inconsistent
   naming, overly complex abstractions, or known tech debt areas.

3. TEST PATTERNS — Find test files for the same layer or module as this
   task. Extract the testing approach used: mocking strategy, assertion
   style, test file structure, and naming conventions.

Include a "## Patterns" section in your output with findings for each
of the three categories above. If nothing notable is found for a
category, write "None found."
```

## Step 3: Present Results

The agent returns a structured "Research Results" block. Present it directly — do not summarize or reformat the agent's output.

If the agent found relevant docs, list them so the user knows what was loaded.
