#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/leak-scan/rotate.ts
 *
 * `rotate-leaked-key <task-id>` — local helper for leak-patrol HITL tasks.
 * Refuses a name the platform manages outside env vars (saying where to set it),
 * a task marked as a secrets-store secret, and any name the agent does not hold
 * as an env var, so it never creates one that would override a secret of the
 * same name. Then reads
 * the replacement value from a no-echo TTY prompt, updates ONLY the leaked env
 * var on the agent via the admin API, and releases the task.
 * The value is never accepted as an argument and never printed, logged or
 * sent anywhere except the agent envs PATCH. Errors carry status codes only.
 *
 * Env: SHIPWRIGHT_TASK_STORE_URL, SHIPWRIGHT_TASK_STORE_TOKEN,
 *      SHIPWRIGHT_API_URL, SHIPWRIGHT_ADMIN_API_KEY
 */

import { managedPlace } from "./managed-names.ts";

export interface RotateDeps {
  /** Arguments after the script name; must be exactly [taskId]. */
  argv: string[];
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  /** Reads the new secret value with echo disabled. */
  prompt: (message: string) => Promise<string>;
  log?: (msg: string) => void;
}

function required(env: RotateDeps["env"], key: string): string {
  const v = (env[key] ?? "").trim();
  if (!v) throw new Error(`${key} is required`);
  return v;
}

export async function runRotate(deps: RotateDeps): Promise<void> {
  const log = deps.log ?? (() => {});
  const { argv } = deps;
  if (argv.length === 0) throw new Error("usage: rotate-leaked-key <task-id>");
  // Never repeat the offending text: it may be the secret itself.
  if (argv.length > 1 || argv[0].startsWith("-") || argv[0].includes("=")) {
    throw new Error(
      "unexpected argument: the new value is never accepted on the command line; usage: rotate-leaked-key <task-id>",
    );
  }
  const taskId = argv[0];
  const storeUrl = required(deps.env, "SHIPWRIGHT_TASK_STORE_URL").replace(
    /\/$/,
    "",
  );
  const storeToken = required(deps.env, "SHIPWRIGHT_TASK_STORE_TOKEN");
  const apiUrl = required(deps.env, "SHIPWRIGHT_API_URL").replace(/\/$/, "");
  const adminKey = required(deps.env, "SHIPWRIGHT_ADMIN_API_KEY");

  const taskPath = `/tasks/${encodeURIComponent(taskId)}`;
  const taskRes = await deps.fetchFn(`${storeUrl}${taskPath}`, {
    headers: { Authorization: `Bearer ${storeToken}` },
  });
  if (taskRes.status === 404) throw new Error("task not found");
  if (!taskRes.ok) throw new Error(`GET /tasks/:id -> ${taskRes.status}`);
  const task = (await taskRes.json()) as {
    metadata?: {
      leakPatrol?: { agentId?: unknown; envVar?: unknown; exposed?: unknown };
    } | null;
  };
  const m = task.metadata?.leakPatrol;
  if (!m || typeof m.agentId !== "string" || typeof m.envVar !== "string") {
    throw new Error(
      "task has no valid metadata.leakPatrol (needs string agentId and envVar)",
    );
  }
  const { agentId, envVar } = m;
  // The env PATCH refuses these, so stop before asking for a value.
  const place = m.exposed === true ? null : managedPlace(envVar);
  if (place) {
    throw new Error(
      `${envVar} is managed by the platform, not as an env var, so nothing was changed on agent ${agentId}. ` +
        place.join(" ").replaceAll("**", ""),
    );
  }

  const envsPath = `/agents/${encodeURIComponent(agentId)}/envs`;
  const current = await deps.fetchFn(`${apiUrl}${envsPath}`, {
    headers: { Authorization: `Bearer ${adminKey}` },
  });
  if (!current.ok) throw new Error(`GET ${envsPath} -> ${current.status}`);
  const { env } = (await current.json()) as { env?: unknown };
  const held = !!env && typeof env === "object" && Object.hasOwn(env, envVar);
  if (m.exposed === true || !held) {
    throw new Error(
      `${envVar} is a secret or is not held as an env var on agent ${agentId}, so nothing was changed: ` +
        "writing one would override the secret. Change it where it is set: the agent's " +
        "secrets (Connections tab), an account secret (Settings > Secrets), the Model " +
        "sign-in card, or the deployment environment.",
    );
  }

  const value = await deps.prompt(`New value for ${envVar} on ${agentId}: `);
  if (!value.trim()) throw new Error("empty value; nothing changed");

  const patch = await deps.fetchFn(`${apiUrl}${envsPath}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${adminKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ env: { [envVar]: value }, secretKeys: [envVar] }),
  });
  if (!patch.ok) throw new Error(`PATCH ${envsPath} -> ${patch.status}`);

  const release = await deps.fetchFn(`${storeUrl}${taskPath}/release`, {
    method: "POST",
    headers: { Authorization: `Bearer ${storeToken}` },
  });
  if (!release.ok) {
    throw new Error(
      `${envVar} on ${agentId} WAS rotated, but the task was not released (POST /tasks/:id/release -> ${release.status})`,
    );
  }
  log(`Rotated ${envVar} on agent ${agentId} and released task ${taskId}.`);
  log(
    "The running agent picks up the new value on its next config sync (~60s).",
  );
}

/** Read a line from the TTY with echo off (raw mode). */
export function promptHidden(message: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    return Promise.reject(new Error("requires an interactive terminal"));
  }
  return new Promise((resolve, reject) => {
    let buf = "";
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\u0003") return done(() => reject(new Error("aborted")));
        if (ch === "\r" || ch === "\n") return done(() => resolve(buf));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    process.stderr.write(message);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

if (import.meta.main) {
  try {
    await runRotate({
      argv: process.argv.slice(2),
      env: process.env,
      fetchFn: fetch,
      prompt: promptHidden,
      log: (m) => process.stdout.write(`${m}\n`),
    });
  } catch (e) {
    process.stderr.write(`rotate-leaked-key failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
