#!/usr/bin/env bash
# Smoke test for the Shipwright local all-in-one image (local/Dockerfile).
#
# Boots the image on a throwaway volume and checks the path a newcomer takes:
# every service answers, a task can be created and read back, a coding agent
# created through the admin API starts by itself with the coding workspace and
# its own scoped credentials, survives a container restart, and is stopped when
# it is deleted. Needs only Docker and curl; uses no model
# credentials, so it never sends a chat message.
#
# Usage: local/smoke.sh <image>
# Env:   SHIPWRIGHT_LOCAL_SMOKE_PORT_BASE (default 23000) — host ports used are
#        base+1 (admin), base+2 (task-store), base+3 (chat), base+460 (metrics).
set -euo pipefail

IMAGE="${1:?usage: local/smoke.sh <image>}"
BASE="${SHIPWRIGHT_LOCAL_SMOKE_PORT_BASE:-23000}"
NAME="shipwright-local-smoke-$$"
VOLUME="$NAME-data"
ADMIN="http://127.0.0.1:$((BASE + 1))"
TASK_STORE="http://127.0.0.1:$((BASE + 2))"
CHAT="http://127.0.0.1:$((BASE + 3))"
METRICS="http://127.0.0.1:$((BASE + 460))"

step() { echo "[smoke] $*"; }
fail() {
  echo "[smoke] FAIL: $*" >&2
  echo "[smoke] last container log lines:" >&2
  docker logs --tail 60 "$NAME" >&2 2>&1 || true
  exit 1
}
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() { # wait_for <seconds> <description> <command...>
  local limit="$1" what="$2" waited=0
  shift 2
  until "$@" >/dev/null 2>&1; do
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = "true" ] || fail "container exited while waiting for $what"
    [ "$waited" -lt "$limit" ] || fail "timed out after ${limit}s waiting for $what"
    sleep 2
    waited=$((waited + 2))
  done
  step "ok: $what (${waited}s)"
}
http_ok() { curl -fsS -o /dev/null "$1"; }
agent_healthy() { docker exec "$NAME" curl -fsS -o /dev/null "http://127.0.0.1:3470/health"; }
agent_stopped() { ! agent_healthy; }
secret() { docker exec "$NAME" sh -c ". /data/secrets.env && printf '%s' \"\$$1\""; }

wait_for_stack() {
  wait_for 240 "task-store ready" http_ok "$TASK_STORE/health/ready"
  wait_for 240 "chat ready" http_ok "$CHAT/health"
  wait_for 240 "admin ready" http_ok "$ADMIN/health/ready"
  wait_for 240 "metrics ready" http_ok "$METRICS/health"
}

step "starting $IMAGE as $NAME"
docker run -d --name "$NAME" -v "$VOLUME:/data" \
  -p "127.0.0.1:$((BASE + 1)):3001" -p "127.0.0.1:$((BASE + 2)):3002" \
  -p "127.0.0.1:$((BASE + 3)):3003" -p "127.0.0.1:$((BASE + 460)):3460" \
  "$IMAGE" >/dev/null
wait_for_stack

TASK_STORE_TOKEN="$(secret TASK_STORE_TOKEN)"
ADMIN_KEY="$(secret AGENT_API_KEY)"
[ -n "$TASK_STORE_TOKEN" ] && [ -n "$ADMIN_KEY" ] || fail "could not read generated secrets"

step "creating and reading back a task"
code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$TASK_STORE/tasks" \
  -H "Authorization: Bearer $TASK_STORE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"SMOKE-1.1","title":"local image smoke","status":"pending","repo":null,"session":"local-smoke"}')"
[ "$code" = "201" ] || fail "task create returned HTTP $code"
curl -fsS -H "Authorization: Bearer $TASK_STORE_TOKEN" "$TASK_STORE/tasks?session=local-smoke" \
  | grep -q '"SMOKE-1.1"' || fail "created task was not returned by the task store"

step "checking the default account exists"
curl -fsS -H "Authorization: Bearer $ADMIN_KEY" "$ADMIN/accounts" \
  | grep -Eq '"id"[[:space:]]*:[[:space:]]*"default"' || fail "default account was not created at bootstrap"

step "checking the dev login reaches the admin console and dashboard"
jar="$(mktemp)"
curl -fsS -c "$jar" -o /dev/null "$ADMIN/admin/dev-login" || fail "dev login failed"
for url in "$ADMIN/admin/agents" "$ADMIN/admin/chat" "$METRICS/dashboard"; do
  code="$(curl -sS -b "$jar" -o /dev/null -w '%{http_code}' "$url")"
  [ "$code" = "200" ] || { rm -f "$jar"; fail "$url returned HTTP $code when logged in"; }
done
rm -f "$jar"

step "creating an agent through the admin API"
agent="$(curl -fsS -X POST "$ADMIN/agents" -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"name":"smoke","specialty":"coding"}')" \
  || fail "agent create failed"
agent_id="$(printf '%s' "$agent" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9_-]*\)".*/\1/p' | head -n1)"
[ -n "$agent_id" ] || fail "agent create returned no id"
wait_for 180 "agent $agent_id started by itself" agent_healthy

step "checking the agent got the coding workspace and its own credentials"
agent_dir="/data/agents/$agent_id"
in_container() { docker exec -e AGENT_DIR="$agent_dir" -e AGENT_ID="$agent_id" "$NAME" bash -c "$1"; }
wait_for 60 "coding workspace rendered" \
  in_container 'grep -q "shipwright:plan-session" "$AGENT_DIR/agent-home/workspace/SPECIALTY.md"'
# A scoped runtime key reads its own agent and nothing else.
in_container '. "$AGENT_DIR/agent.env"
  code() { curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $AGENT_RUNTIME_KEY" "http://127.0.0.1:3001/$1"; }
  [ "$(code "agents/$AGENT_ID/config")" = "200" ] && [ "$(code agents)" = "403" ]' \
  || fail "the agent's runtime key is not scoped to that agent"
in_container '. "$AGENT_DIR/agent.env"
  curl -fsS -o /dev/null -H "Authorization: Bearer $AGENT_TASK_STORE_TOKEN" "http://127.0.0.1:3002/tasks?limit=1"' \
  || fail "the agent's task-store token was rejected"
if docker logs "$NAME" 2>&1 | grep -E "could not resolve workspace templates|baked-marketplaces returned 403"; then
  fail "the agent logged a startup problem the image is meant to prevent"
fi

step "restarting the container"
docker restart "$NAME" >/dev/null
wait_for_stack
wait_for 180 "agent $agent_id back after restart" agent_healthy
curl -fsS -H "Authorization: Bearer $TASK_STORE_TOKEN" "$TASK_STORE/tasks?session=local-smoke" \
  | grep -q '"SMOKE-1.1"' || fail "task did not survive the restart"

step "deleting the agent"
code="$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE "$ADMIN/agents/$agent_id" -H "Authorization: Bearer $ADMIN_KEY")"
case "$code" in 200 | 204) ;; *) fail "agent delete returned HTTP $code" ;; esac
wait_for 120 "agent runtime stopped after delete" agent_stopped

step "PASS"
