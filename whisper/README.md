# Whisper security rebuild

This derivative retains the v2.0.1 application, entrypoint and API (v2 defaults ASR_ENGINE to faster_whisper; the chart does not set it),
while updating Debian 13 (trixie) Brotli packages for CVE-2026-111497. The build fails if
its parent is not trixie or an installed Brotli package is older than
`1.0.9-2+deb12u1` (the Debian security fix).

It also replaces the parent's PyAV 19.0.2, which bundles ffmpeg 9.0.2
(CVE-2026-135734, CVE-2026-135736, CVE-2026-135743), with PyAV 19.2.0, which
bundles ffmpeg 9.1. The wheel is hash-pinned in `requirements-av.txt` for amd64
and arm64 and installed into `/app/.venv` using the pip wheel bundled with
Python, so pip itself is not added to the image.

Build and check locally:

```sh
docker build --platform linux/amd64 -f whisper/Dockerfile -t shipwright-whisper:security .
bash whisper/verify-image.sh shipwright-whisper:security
```

`verify-image.sh IMAGE [PLATFORM]` (default `linux/amd64`) checks the Brotli,
PyAV and ffmpeg versions, the launch contract and non-root user, then starts the
container with `ASR_MODEL=tiny` and transcribes `testdata/jfk.mp3` (an 11 second
clip of President Kennedy's 1961 inaugural address, public domain) through
`/asr`. It needs network access to download the model. Pull requests run it on
amd64 (`whisper validate`) and arm64 (`whisper validate arm64`); only amd64 is
published.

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
