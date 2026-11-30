# Keep the existing application and API contract; refresh its Debian Brotli libraries.
FROM onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b

RUN . /etc/os-release \
    && test "$VERSION_CODENAME" = bookworm \
    && apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade libbrotli1 libbrotli-dev \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libbrotli1)" ge '1.0.9-2+deb12u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libbrotli-dev)" ge '1.0.9-2+deb12u1' \
    && rm -rf /var/lib/apt/lists/*
