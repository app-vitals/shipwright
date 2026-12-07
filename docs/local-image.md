# Local all-in-one image

`shipwright-local` is one container that runs the whole Shipwright stack for a trial on your own machine: PostgreSQL, the admin console, the metrics dashboard, the task store, the chat service and the agent runtime. The only prerequisite is Docker.

> **Local trial only.** The admin console runs with authentication **off**. Publish the ports on `127.0.0.1` as shown below and never expose them to a network. For a real deployment use the [Helm chart](./helm-repo.md).

## Run it with one prompt

Paste this into [Claude Code](https://www.anthropic.com/claude-code). It starts the container, waits for it, opens the admin console in your browser and tells you what to do next:

```text
Set up Shipwright Harness on this machine with Docker, then walk me through it.

1. Check that Docker is running:
     docker info
   If Docker is missing or not running, stop and tell me how to install or
   start it. Do not install it for me.

2. Start Shipwright. If a container named shipwright-local already exists,
   run "docker start shipwright-local" instead.
     docker run -d --name shipwright-local --platform linux/amd64 \
       --pull always -v shipwright-local-data:/data \
       -p 127.0.0.1:3001:3001 -p 127.0.0.1:3460:3460 \
       -p 127.0.0.1:3002:3002 -p 127.0.0.1:3003:3003 \
       ghcr.io/app-vitals/shipwright-local:latest
   The first run downloads about 1.3 GB, so tell me it can take 5 to 10 minutes.
   If a port is already in use, tell me which one and stop.

3. Wait until http://localhost:3001/health/ready answers. Allow 3 minutes.
   If it never answers, show me the output of:
     docker logs --tail 40 shipwright-local

4. Open http://localhost:3001/admin/dev-login in my browser
   (macOS: open, Linux: xdg-open, Windows: start).

5. Then tell me, as a short list:
   - I am signed in as a local admin. Authentication is off, so this is only
     for trying Shipwright on my own machine.
   - Next, create an agent at http://localhost:3001/admin/agents/new and fill
     in the Claude Code OAuth Token or Anthropic API Key field. I will type
     the key into the browser myself. Never ask me to paste a key into this
     conversation.
   - The agent starts by itself a few seconds later. Talk to it in the Chat tab.
   - The metrics dashboard is at http://localhost:3460/dashboard.
   - To stop it: docker stop shipwright-local
   - To remove it and its data:
     docker rm -f shipwright-local && docker volume rm shipwright-local-data
```

The same prompt is in the README and on [shipwrightharness.com](https://shipwrightharness.com/docs/getting-started). Its source of truth is `LOCAL_TRY_PROMPT_LINES` in `site/src/consts.ts`; `local-quickstart.content.test.ts` fails when a copy drifts.

## Run it by hand

```bash
docker run -d --name shipwright-local --platform linux/amd64 \
  --pull always -v shipwright-local-data:/data \
  -p 127.0.0.1:3001:3001 -p 127.0.0.1:3460:3460 \
  -p 127.0.0.1:3002:3002 -p 127.0.0.1:3003:3003 \
  ghcr.io/app-vitals/shipwright-local:latest
```

Then:

1. Open <http://localhost:3001/admin/dev-login>. It signs you in as a local admin.
2. Create an agent at <http://localhost:3001/admin/agents/new> and fill in the **Claude Code OAuth Token** or **Anthropic API Key** field. Slack and GitHub are optional.
3. Chat with it in the **Chat** tab.

The agent's runtime starts by itself a few seconds after you create the agent, and stops when you delete it. No agent exists until you create one.

| Port | What |
|------|------|
| 3001 | Admin console and API |
| 3460 | Metrics dashboard (`/dashboard`) |
| 3002 | Task-store API |
| 3003 | Chat service API |

`docker logs -f shipwright-local` shows every service's output, prefixed with its name. Everything that must survive a restart lives on the `/data` volume: the databases, the generated secrets (`/data/secrets.env`) and each agent's home directory (`/data/agents/<id>/`). To start over, remove the container and the volume:

```bash
docker rm -f shipwright-local && docker volume rm shipwright-local-data
```

## What it is not

- **Not secured.** Authentication is off: anyone who can reach the admin port is an admin. Each agent does get its own scoped credentials (an admin runtime key, a chat token and a task-store token), as it would on Kubernetes.
- **amd64 only.** On Apple Silicon it runs under emulation, which works but is slower. `--platform linux/amd64` in the run command is what makes Docker accept the image on an arm64 machine.
- **Not a deployment.** There is no Kubernetes provisioning; agents run as processes inside the container. The task store's MCP server is not included.

## Versions

The image is versioned with the Helm chart: `shipwright-local:1.2.3` runs the service source of the `chart-1.2.3` tag with the agent and chat images that chart pins. `:latest` is the most recently published version. Each version is a single flattened layer, so a new version is a full download.

To move an existing trial to the newest version, remove the container and run the command (or the prompt) again. `--pull always` fetches the new image, and the `shipwright-local-data` volume keeps your agents and settings:

```bash
docker rm -f shipwright-local
```

## Publishing a version

Publishing is manual and is not part of the release pipeline. Run the **Local Image** workflow (`.github/workflows/local-image.yml`) from the Actions tab. It takes no inputs: it resolves the newest published chart version, builds the image, runs the smoke test and pushes `shipwright-local:<version>` and `:latest`. If that version is already published it does nothing.

The services are built from the chart tag's source; the Dockerfile, entrypoint and smoke test come from the branch the workflow is run on.

## Building it yourself

```bash
task local:image   # builds shipwright-local:dev from this checkout
task local:smoke   # boots it on a throwaway volume and checks the newcomer path
```

`task local:image` builds the services from your working tree and takes the agent and chat images from the newest published chart (`scripts/local-image-resolve.ts`). `local/smoke.sh` needs only Docker and curl and uses no model credential: it checks that every service answers, that a task can be created and read back, and that an agent starts by itself, survives a restart and stops when deleted.

How the image is put together (`local/Dockerfile`):

- admin, metrics and task-store are installed once, from one checkout, with production dependencies only;
- chat and the agent runtime are copied from their published images;
- the result is flattened into one layer so files removed from the agent base actually leave the image.

`local/entrypoint.sh` starts PostgreSQL, generates the secrets on first boot, starts the services in dependency order and then watches the admin API for agents. Once the admin is ready (it migrates its own schema at boot), the entrypoint creates the `default` account in the admin database with an idempotent `INSERT ... ON CONFLICT DO NOTHING` (the accounts API cannot choose an id), and the task store runs with `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID=default`, so tasks and agents share one account. `local/smoke.sh` checks the account exists.
