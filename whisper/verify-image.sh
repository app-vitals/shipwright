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
parent=onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b
docker pull --platform linux/amd64 "$parent" >/dev/null
contract='{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.ExposedPorts}} {{json .Config.User}} {{json .Config.WorkingDir}}'
test "$(docker image inspect --platform linux/amd64 --format "$contract" "$image")" = "$(docker image inspect --platform linux/amd64 --format "$contract" "$parent")"
