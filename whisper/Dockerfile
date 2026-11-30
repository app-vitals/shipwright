# Keep the existing application and API contract; refresh its Debian Brotli libraries.
FROM onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b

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
