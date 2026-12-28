#!/usr/bin/env bash
set -euo pipefail
image=${1:?usage: verify-image.sh IMAGE}
# Verify the installed package database, rather than a tag or SBOM assertion.
docker run --rm --platform linux/amd64 --entrypoint /bin/sh "$image" -ec '
  . /etc/os-release
  test "$VERSION_CODENAME" = trixie
  for package in libbrotli1 libbrotli-dev; do
    dpkg-query -W -f="\${Status}" "$package" 2>/dev/null | grep -q "install ok installed" || continue
    version=$(dpkg-query -W -f="\${Version}" "$package")
    dpkg --compare-versions "$version" ge 1.0.9-2+deb12u1
    printf "%s=%s\n" "$package" "$version"
  done
'
# The derivative must retain the parent application launch contract.
parent=ghcr.io/app-vitals/mirror/onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b
docker pull --platform linux/amd64 "$parent" >/dev/null
contract='{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.ExposedPorts}} {{json .Config.WorkingDir}}'
test "$(docker image inspect --platform linux/amd64 --format "$contract" "$image")" = "$(docker image inspect --platform linux/amd64 --format "$contract" "$parent")"
# The image intentionally differs from the parent by running as a fixed non-root user.
uid=$(docker run --rm --platform linux/amd64 --entrypoint id "$image" -u)
test "$uid" != 0
test "$uid" = 10001
# Smoke test: the container starts as non-root and serves /docs on port 9000.
cid=$(docker run -d --platform linux/amd64 -p 127.0.0.1::9000 "$image")
trap 'docker rm -f "$cid" >/dev/null 2>&1 || true' EXIT
port=$(docker port "$cid" 9000/tcp | head -n1 | sed "s/.*://")
ok=0
for _ in $(seq 1 60); do
  if test "$(curl -s -o /dev/null -w "%{http_code}" "http://localhost:$port/docs" || true)" = 200; then ok=1; break; fi
  test "$(docker inspect -f "{{.State.Running}}" "$cid")" = true || break
  sleep 2
done
if test "$ok" != 1; then docker logs "$cid" >&2 || true; echo "smoke test failed: /docs did not return 200" >&2; exit 1; fi
echo "smoke ok: uid=$uid /docs=200"
