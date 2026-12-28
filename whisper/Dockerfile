# Keep the existing application and API contract; refresh its Debian Brotli libraries.
FROM ghcr.io/app-vitals/mirror/onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b

RUN . /etc/os-release \
    && test "$VERSION_CODENAME" = trixie \
    && apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade libbrotli1 libbrotli-dev \
    && for package in libbrotli1 libbrotli-dev; do \
         if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then \
           dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '1.0.9-2+deb12u1' || exit 1; \
         fi; \
       done \
    && rm -rf /var/lib/apt/lists/*

# Run as a fixed numeric non-root user so Kubernetes runAsNonRoot can verify it.
# The parent runs as root with caches under /root/.cache; relocate them.
ENV HOME=/home/whisper \
    XDG_CACHE_HOME=/home/whisper/.cache \
    HF_HOME=/home/whisper/.cache/huggingface
RUN groupadd --gid 10001 whisper \
    && useradd --uid 10001 --gid 10001 --home-dir /home/whisper --create-home --shell /usr/sbin/nologin whisper \
    && mkdir -p /home/whisper/.cache/huggingface \
    && if [ -d /root/.cache ]; then \
         cp -a /root/.cache/. /home/whisper/.cache/ && rm -rf /root/.cache; \
       fi \
    && chown -R 10001:10001 /home/whisper
USER 10001:10001
