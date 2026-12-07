#!/usr/bin/env bash
# Entrypoint for the Shipwright local all-in-one container (local/Dockerfile).
#
# Starts PostgreSQL, generates secrets on first boot, runs the task-store, chat,
# admin and metrics services, then starts an agent runtime for every agent that
# exists in the admin console. If a service exits, the whole container stops so
# a failure is visible instead of leaving a half-working stack.
#
# LOCAL TRIAL ONLY: the admin console runs with authentication off.
set -euo pipefail

# Environment of the agent base image (PATH, browser path, ...), recorded at
# build time because the flattened image carries no ENV of its own.
# shellcheck disable=SC1091
. /srv/agent-base.env

DATA=/data
PGDATA="$DATA/postgres"
SECRETS="$DATA/secrets.env"
AGENTS_DIR="$DATA/agents"
PGBIN="$(dirname "$(find /usr/lib/postgresql -name initdb -type f | head -n1)")"
[ -x "$PGBIN/initdb" ] || { echo "[local] PostgreSQL binaries not found" >&2; exit 1; }

ADMIN_PORT=3001
METRICS_PORT=3460
TASK_STORE_PORT=3002
CHAT_PORT=3003
# Agent health ports count up from here; kept clear of the service ports above.
AGENT_HEALTH_PORT_BASE=3470

log() { echo "[local] $*"; }
as_app() { setpriv --reuid=1000 --regid=1000 --clear-groups "$@"; }
as_pg() { setpriv --reuid=postgres --regid=postgres --init-groups "$@"; }
hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

mkdir -p "$PGDATA" "$AGENTS_DIR"
chown -R postgres:postgres "$PGDATA"
chmod 700 "$PGDATA"

# --- secrets: generated once, kept on the volume ----------------------------
if [ ! -s "$SECRETS" ]; then
  log "first boot: generating secrets"
  (
    umask 077
    {
      echo "PG_PASSWORD=$(hex 16)"
      echo "SESSION_SECRET=$(hex 32)"
      echo "ENCRYPTION_KEY=$(hex 32)"
      echo "TASK_STORE_TOKEN=$(hex 24)"
      echo "CHAT_ADMIN_TOKEN=$(hex 24)"
      echo "AGENT_API_KEY=$(hex 24)"
    } >"$SECRETS"
  )
fi
# shellcheck disable=SC1090
. "$SECRETS"

# --- postgres ---------------------------------------------------------------
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  log "first boot: initialising PostgreSQL"
  as_pg "$PGBIN/initdb" -D "$PGDATA" --auth-local=trust --auth-host=scram-sha-256 -U postgres >/dev/null
fi
as_pg "$PGBIN/pg_ctl" -D "$PGDATA" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp" -l "$PGDATA/server.log" -w start >/dev/null
psql_admin() { as_pg "$PGBIN/psql" -h /tmp -U postgres -v ON_ERROR_STOP=1 --no-psqlrc -qAt "$@"; }

psql_admin -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='shipwright') THEN CREATE ROLE shipwright LOGIN; END IF; END \$\$;"
psql_admin -c "ALTER ROLE shipwright WITH PASSWORD '$PG_PASSWORD'"
for db in shipwright_admin shipwright_metrics shipwright_task_store shipwright_chat; do
  exists="$(psql_admin -c "SELECT 1 FROM pg_database WHERE datname='$db'")"
  [ "$exists" = "1" ] || psql_admin -c "CREATE DATABASE $db OWNER shipwright"
done
dsn() { echo "postgresql://shipwright:${PG_PASSWORD}@127.0.0.1:5432/$1"; }

# --- services ---------------------------------------------------------------
PIDS=()
start() { # start <name> <dir> <entry> KEY=VAL...
  local name="$1" dir="$2" entry="$3"
  shift 3
  log "starting $name"
  (
    cd "$dir"
    as_app env HOME=/tmp "$@" bun run "$entry" 2>&1 | sed -u "s/^/[$name] /"
  ) &
  PIDS+=("$!")
}

wait_http() { # wait_http <name> <url> [seconds]
  local name="$1" url="$2" limit="${3:-180}" waited=0
  until curl -fsS -o /dev/null "$url" 2>/dev/null; do
    if [ "$waited" -ge "$limit" ]; then
      log "ERROR: $name did not become ready at $url within ${limit}s"
      exit 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
  log "$name ready"
}

shutdown() {
  log "stopping"
  kill "${AGENT_SUPERVISOR:-}" 2>/dev/null || true
  pkill -u 1000 2>/dev/null || true
  kill "${PIDS[@]}" 2>/dev/null || true
  as_pg "$PGBIN/pg_ctl" -D "$PGDATA" -m fast -w stop >/dev/null 2>&1 || true
}
trap shutdown EXIT
trap 'exit 0' TERM INT

start task-store /srv/shipwright task-store/src/main.ts \
  PORT="$TASK_STORE_PORT" \
  DATABASE_URL_SHIPWRIGHT_TASK_STORE="$(dsn shipwright_task_store)" \
  TASK_STORE_SEED_ADMIN_TOKEN="$TASK_STORE_TOKEN" \
  SHIPWRIGHT_TASK_STORE_ACCOUNT_ID=default

start chat /srv/chat chat/src/main.ts \
  PORT="$CHAT_PORT" \
  DATABASE_URL_SHIPWRIGHT_CHAT="$(dsn shipwright_chat)" \
  CHAT_SEED_ADMIN_TOKEN="$CHAT_ADMIN_TOKEN"

wait_http task-store "http://127.0.0.1:$TASK_STORE_PORT/health/ready"
wait_http chat "http://127.0.0.1:$CHAT_PORT/health"

start admin /srv/shipwright admin/src/main.ts \
  PORT="$ADMIN_PORT" \
  NODE_ENV=development \
  ADMIN_DEV_AUTH=true \
  DATABASE_URL_SHIPWRIGHT_ADMIN="$(dsn shipwright_admin)" \
  SHIPWRIGHT_SESSION_SECRET="$SESSION_SECRET" \
  SHIPWRIGHT_ENCRYPTION_KEY="$ENCRYPTION_KEY" \
  SHIPWRIGHT_ADMIN_APP_BASE_URL="http://localhost:$ADMIN_PORT" \
  SHIPWRIGHT_ADMIN_API_KEYS="local-agent:${AGENT_API_KEY}:*" \
  METRICS_DASHBOARD_URL="http://localhost:$METRICS_PORT/dashboard" \
  SHIPWRIGHT_TASK_STORE_URL="http://127.0.0.1:$TASK_STORE_PORT" \
  SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN="$TASK_STORE_TOKEN" \
  SHIPWRIGHT_CHAT_SERVICE_URL="http://127.0.0.1:$CHAT_PORT" \
  SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN="$CHAT_ADMIN_TOKEN"

wait_http admin "http://127.0.0.1:$ADMIN_PORT/health/ready"

# --- default account --------------------------------------------------------
# The admin has migrated its schema by now. Create the account that the
# task-store's SHIPWRIGHT_TASK_STORE_ACCOUNT_ID=default names; the accounts API
# cannot set an id, so insert directly. Idempotent across restarts.
# maxAgents is a per-account agent quota (0 would refuse every agent).
psql_admin -d shipwright_admin <<'SQL'
INSERT INTO "Account" ("id", "name", "status", "maxAgents", "createdAt", "updatedAt")
VALUES ('default', 'Default', 'active', 1000, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
SQL
log "default account ready"

start metrics /srv/shipwright metrics/src/server.ts \
  METRICS_API_PORT="$METRICS_PORT" \
  SHIPWRIGHT_SESSION_SECRET="$SESSION_SECRET" \
  METRICS_DATABASE_URL="$(dsn shipwright_metrics)" \
  METRICS_ADMIN_URL="http://127.0.0.1:$ADMIN_PORT" \
  METRICS_ADMIN_APP_URL="http://localhost:$ADMIN_PORT" \
  METRICS_TASK_STORE_URL="http://127.0.0.1:$TASK_STORE_PORT" \
  METRICS_TASK_STORE_TOKEN="$TASK_STORE_TOKEN" \
  METRICS_TASK_STORE_ACCOUNT_ID=default

wait_http metrics "http://127.0.0.1:$METRICS_PORT/health"

# --- agents: started automatically when created in the admin console ---------
# Nothing is provisioned up front. A watcher polls the admin for agents; for
# each new one it mints the agent's own credentials and starts an agent runtime
# in this container, and it stops the runtime of an agent that has been deleted.
# Each agent gets its own home, state directory and health port, and is
# supervised separately so an agent exit never takes the stack down.
#
# The credentials are what the Kubernetes provisioner would hand a pod: a
# runtime key for the admin API scoped to that one agent, a chat token and a
# task-store token. The wildcard AGENT_API_KEY stays with this script (it lists
# agents and mints those credentials) and is never given to an agent.

# Prints one agent id per line. Fails when the admin could not be read, so a
# caller can tell "no agents" from "admin unreachable".
fetch_agent_ids() {
  local body
  body="$(curl -fsS -H "Authorization: Bearer $AGENT_API_KEY" "http://127.0.0.1:$ADMIN_PORT/agents" 2>/dev/null)" || return 1
  printf '%s' "$body" | bun -e '
    const data = JSON.parse(await Bun.stdin.text());
    const agents = Array.isArray(data) ? data : data.agents;
    if (!Array.isArray(agents)) process.exit(1);
    for (const agent of agents) {
      // Ids become directory names, so accept only a safe character set.
      if (typeof agent?.id === "string" && /^[A-Za-z0-9_-]+$/.test(agent.id)) console.log(agent.id);
    }
  ' 2>/dev/null
}

# 0 = the agent exists, 1 = it was deleted, 2 = the admin could not be read.
agent_state() {
  local ids
  ids="$(fetch_agent_ids)" || return 2
  grep -qx -- "$1" <<<"$ids" && return 0
  return 1
}

json_string_field() { # json_string_field <field>; reads JSON on stdin
  FIELD="$1" bun -e '
    const value = JSON.parse(await Bun.stdin.text())[process.env.FIELD];
    if (typeof value !== "string" || value === "") process.exit(1);
    console.log(value);
  ' 2>/dev/null
}

# mint_token <url> <bearer> <json body>; prints the raw token of the response.
mint_token() {
  local resp
  resp="$(curl -fsS -X POST "$1" -H "Authorization: Bearer $2" \
    -H 'Content-Type: application/json' -d "$3")" || return 1
  printf '%s' "$resp" | json_string_field rawToken
}

# ensure_agent_credential <env file> <NAME> <url> <bearer> <json body>
# Appends NAME=<minted token> to the env file unless NAME is already there, so
# an agent.env written by an older image gains the credentials it lacks.
ensure_agent_credential() {
  local file="$1" name="$2" token
  grep -q "^$name=" "$file" 2>/dev/null && return 0
  token="$(mint_token "$3" "$4" "$5")" || return 1
  (
    umask 077
    echo "$name=$token" >>"$file"
  )
}

prepare_agent() { # prepare_agent <id>; brings $AGENTS_DIR/<id>/agent.env up to date
  local id="$1" dir="$AGENTS_DIR/$1" env_file="$AGENTS_DIR/$1/agent.env" slot
  if [ ! -d "$dir/home" ]; then
    mkdir -p "$dir/home" "$dir/agent-home"
    # Seed the agent's HOME from the image's so its shell and tool setup carry over.
    cp -a /home/bun/. "$dir/home/" 2>/dev/null || true
    chown -R 1000:1000 "$dir"
  fi
  if ! grep -q '^AGENT_HEALTH_PORT=' "$env_file" 2>/dev/null; then
    # agent.env files are never removed, so the count only grows and every
    # agent keeps a distinct port across restarts.
    slot="$(find "$AGENTS_DIR" -mindepth 2 -maxdepth 2 -name agent.env | wc -l)"
    (
      umask 077
      echo "AGENT_HEALTH_PORT=$((AGENT_HEALTH_PORT_BASE + slot))" >>"$env_file"
    )
  fi
  ensure_agent_credential "$env_file" AGENT_RUNTIME_KEY \
    "http://127.0.0.1:$ADMIN_PORT/agents/$id/tokens" "$AGENT_API_KEY" \
    '{"label":"local-runtime"}' || return 1
  ensure_agent_credential "$env_file" AGENT_CHAT_TOKEN \
    "http://127.0.0.1:$CHAT_PORT/tokens" "$CHAT_ADMIN_TOKEN" \
    "{\"label\":\"local-agent\",\"agentId\":\"$id\"}" || return 1
  ensure_agent_credential "$env_file" AGENT_TASK_STORE_TOKEN \
    "http://127.0.0.1:$TASK_STORE_PORT/tokens" "$TASK_STORE_TOKEN" \
    "{\"label\":\"local-agent\",\"agentId\":\"$id\"}" || return 1
}

run_agent() { # run_agent <id>; restarts the runtime until the agent is deleted
  local id="$1" dir="$AGENTS_DIR/$1" tag="agent:${1: -6}" pid state
  # shellcheck disable=SC1091
  . "$dir/agent.env"
  cd /app
  while true; do
    # `exec setsid` inside the subshell makes $! both the runtime's pid and the
    # id of its own process group, so stop_deleted_agents can signal the runtime
    # together with every process it spawned.
    (
      exec setsid setpriv --reuid=1000 --regid=1000 --clear-groups env HOME="$dir/home" \
        SHIPWRIGHT_AGENT_ID="$id" \
        SHIPWRIGHT_API_URL="http://127.0.0.1:$ADMIN_PORT" \
        SHIPWRIGHT_AGENT_API_KEY="$AGENT_RUNTIME_KEY" \
        SHIPWRIGHT_HEALTH_PORT="$AGENT_HEALTH_PORT" \
        AGENT_HOME="$dir/agent-home" \
        SHIPWRIGHT_REPO_DIR="$dir/agent-home/workspace/repos" \
        SHIPWRIGHT_WORKTREE_DIR="$dir/agent-home/workspace/worktrees" \
        SHIPWRIGHT_CHAT_SERVICE_URL="http://127.0.0.1:$CHAT_PORT" \
        SHIPWRIGHT_CHAT_SERVICE_TOKEN="$AGENT_CHAT_TOKEN" \
        SHIPWRIGHT_TASK_STORE_URL="http://127.0.0.1:$TASK_STORE_PORT" \
        SHIPWRIGHT_TASK_STORE_TOKEN="$AGENT_TASK_STORE_TOKEN" \
        bun run /app/runtime/entrypoint-main.ts
    ) > >(sed -u "s/^/[$tag] /") 2>&1 &
    pid=$!
    echo "$pid" >"$dir/pid"
    wait "$pid" || true
    rm -f "$dir/pid"
    state=0
    agent_state "$id" || state=$?
    if [ "$state" -eq 1 ]; then
      log "agent $id was deleted; not restarting"
      return 0
    fi
    log "agent $id exited; restarting in 10s"
    sleep 10
  done
}

stop_deleted_agents() { # stop_deleted_agents <ids, one per line>
  local ids="$1" pidfile id
  for pidfile in "$AGENTS_DIR"/*/pid; do
    [ -e "$pidfile" ] || continue
    id="$(basename "$(dirname "$pidfile")")"
    grep -qx -- "$id" <<<"$ids" && continue
    log "agent $id was deleted; stopping its runtime"
    kill -- "-$(cat "$pidfile")" 2>/dev/null || true
  done
}

watch_agents() {
  local started=" " ids id
  while true; do
    # Act only on a successful read: an unreachable admin must not look like
    # "every agent was deleted".
    if ids="$(fetch_agent_ids)"; then
      for id in $ids; do
        case "$started" in *" $id "*) continue ;; esac
        if prepare_agent "$id"; then
          log "starting agent $id"
          run_agent "$id" &
          started="$started$id "
        else
          log "WARNING: could not prepare agent $id; will retry"
        fi
      done
      stop_deleted_agents "$ids"
    fi
    sleep 5
  done
}
rm -f "$AGENTS_DIR"/*/pid
watch_agents &
AGENT_SUPERVISOR=$!

cat <<EOF

[local] Shipwright $(cat /srv/VERSION) is up.
[local]   admin console      http://localhost:$ADMIN_PORT/admin/dev-login
[local]   chat               http://localhost:$ADMIN_PORT/admin/chat
[local]   metrics dashboard  http://localhost:$METRICS_PORT/dashboard
[local]   task-store API     http://localhost:$TASK_STORE_PORT
[local]   chat service API   http://localhost:$CHAT_PORT
[local] Create an agent at http://localhost:$ADMIN_PORT/admin/agents/new
[local] It starts automatically; then chat with it in the Chat tab.
[local] Authentication is OFF. Keep these ports on 127.0.0.1.

EOF

# Stop the container as soon as any service exits.
wait -n "${PIDS[@]}"
log "ERROR: a service exited; stopping the container"
exit 1
