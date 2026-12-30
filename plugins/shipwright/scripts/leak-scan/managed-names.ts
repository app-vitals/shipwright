/**
 * Names the platform admin manages outside env vars: since platform 18.0.0 its
 * env routes refuse to write them (422). The platform does not export the list
 * and the plugin is standalone, so it is repeated here; rotate.unit.test.ts
 * checks it against the composed spec (admin/openapi.json).
 */
import { SIGN_IN_NAMES } from "./ancestor-env.ts";

const DELETE_LEFTOVER =
  "If the agent still lists an env var of this name, delete it.";

const GROUPS: { names: string[]; place: string[] }[] = [
  {
    names: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    place: [
      "Set the new value on the Connections tab (Slack card).",
      DELETE_LEFTOVER,
    ],
  },
  {
    names: ["GROQ_API_KEY", "ELEVENLABS_API_KEY"],
    place: [
      "Set the new value on the Connections tab (Voice card).",
      DELETE_LEFTOVER,
    ],
  },
  {
    names: ["GH_TOKEN"],
    place: [
      "Set the new value with Replace on the Connections tab (GitHub card), which also updates",
      "an env var copy.",
    ],
  },
  {
    names: ["SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN"],
    place: [
      "Set the new value with PUT /agents/{id}/runtime-credentials.",
      DELETE_LEFTOVER,
    ],
  },
  {
    names: ["SHIPWRIGHT_AGENT_TOOLS_API_KEY", "SHIPWRIGHT_AGENT_API_KEY"],
    place: ["The platform sets this value itself; it cannot be set by hand."],
  },
  {
    names: [
      "SLACK_APP_ID",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      "SLACK_SIGNING_SECRET",
    ],
    place: [
      "Set the new value on the agent page under Sync Manifest, Slack app details.",
      DELETE_LEFTOVER,
    ],
  },
  {
    names: SIGN_IN_NAMES,
    place: [
      "Set the new value on the agent's **Model sign-in** card (Connections tab). If it comes from",
      "an account secret, update that secret under Settings > Secrets instead.",
      "For a self-hosted agent, also check the environment of the agent's own deployment.",
    ],
  },
];

/** Where to set a managed name, as lines of text; null for a plain env var. */
export function managedPlace(name: string): string[] | null {
  return GROUPS.find((g) => g.names.includes(name))?.place ?? null;
}
