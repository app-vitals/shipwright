# Local all-in-one image

`shipwright-local` is one container that runs the whole Shipwright stack for a trial on your own machine: PostgreSQL, the admin console, the metrics dashboard, the task store, the chat service and the agent runtime. The only prerequisite is Docker.

> **Local trial only.** The admin console runs with authentication **off**. Publish the ports on `127.0.0.1` as shown below and never expose them to a network. For a real deployment use the [Helm chart](./helm-repo.md).

## Run it

```bash
docker run -d --name shipwright-local \
  -v shipwright-local-data:/data \
  -p 127.0.0.1:3001:3001 -p 127.0.0.1:3460:3460 \
  -p 127.0.0.1:3002:3002 -p 127.0.0.1:3003:3003 \
  ghcr.io/app-vitals/shipwright-local:latest
```

Then:

1. Open <http://localhost:3001/admin/dev-login>. It signs you in as a local admin.
2. Create an agent at <http://localhost:3001/admin/agents/new> and give it a model credential (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`) under its environment variables.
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

- **Not secured.** Authentication is off and one admin API key is shared by every agent in the container.
- **amd64 only.** On Apple Silicon it runs under emulation, which works but is slower.
- **Not a deployment.** There is no Kubernetes provisioning; agents run as processes inside the container. The task store's MCP server is not included.

## Versions

The image is versioned with the Helm chart: `shipwright-local:1.2.3` runs the service source of the `chart-1.2.3` tag with the agent and chat images that chart pins. `:latest` is the most recently published version. Each version is a single flattened layer, so a new version is a full download.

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

`local/entrypoint.sh` starts PostgreSQL, generates the secrets on first boot, starts the services in dependency order and then watches the admin API for agents.
