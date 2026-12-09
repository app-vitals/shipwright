# Whisper security rebuild

This derivative retains the v2.0.1 application, entrypoint and API (v2 defaults ASR_ENGINE to faster_whisper; the chart does not set it),
while updating Debian 13 (trixie) Brotli packages for CVE-2026-111497. The build fails if
its parent is not trixie or an installed Brotli package is older than
`1.0.9-2+deb12u1` (the Debian security fix).

Build and check locally:

```sh
docker build --platform linux/amd64 -f whisper/Dockerfile -t shipwright-whisper:security .
docker run --rm --entrypoint dpkg-query shipwright-whisper:security -W libbrotli1 libbrotli-dev
```

## Non-root runtime

The image runs as uid/gid 10001 (`whisper`, home `/home/whisper`, no login shell).
The model cache is `/home/whisper/.cache` (`HF_HOME=/home/whisper/.cache/huggingface`);
any cache baked into the parent under `/root/.cache` is moved there at build time.
Operators mounting a volume over the model cache must mount it at
`/home/whisper/.cache` (not `/root/.cache`) and make it writable by uid 10001
(for example `fsGroup: 10001`).

The `whisper-*` jobs in `release.yml` build on pull requests and publishes only after a successful
CI run for the same upstream-main commit. It uses a commit-specific tag
`ghcr.io/app-vitals/shipwright-whisper:sha-<commit>`. No chart default or running
installation changes until an operator selects the published image by digest.
If automatic publication was missed (for example an earlier Whisper commit's CI
failed and a later unrelated commit passed), dispatch the recovery from main with
the successful CI run id:

```sh
gh workflow run release.yml --repo app-vitals/shipwright --ref main -f ci_run_id=123456
```

The recovery validates the workflow id, upstream repository, main branch, push
event, completed/success state and exact SHA through the Actions API. It does not
accept a fork run, PR run or failed CI as publication authority.

Verify `/docs` and `/asr` with the same model settings before rollout and obtain a
fresh image scan afterward. Package-version checks are not full image clearance.

Admin, metrics and task-store use Bun. Their Dockerfiles pin Bun 1.4.4's image
index digest and refresh inherited Debian packages during each rebuild.
`process.version` in Bun is a Node-compatibility value, not the installed Node
binary version; record `Bun.version` and `process.execPath` during validation.
The platform-owned chat/runtime images are released from app-vitals/agent.

References:
- https://security-tracker.debian.org/tracker/CVE-2026-111497
- https://bun.com/blog/bun-v1.4.4
