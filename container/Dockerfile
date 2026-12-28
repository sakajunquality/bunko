FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
USER root
COPY container/debian.sources /etc/apt/sources.list.d/debian.sources
RUN . /etc/os-release && test "$VERSION_CODENAME" = trixie \
 && apt-get -o Acquire::Retries=3 update \
 && apt-get -o Acquire::Retries=3 upgrade -y --no-install-recommends \
 && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates gpgv git \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/bunko /work /out /home/bunko/.cache \
 && chown -R 65532:65532 /work /out /home/bunko
ARG BUNKO_VERSION
ARG BUNKO_REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/sakajunquality/bunko" \
      org.opencontainers.image.title="bunko" \
      org.opencontainers.image.documentation="https://github.com/sakajunquality/bunko/blob/main/docs/CI.md" \
      org.opencontainers.image.description="Build OCI images from Bun applications without Dockerfiles" \
      org.opencontainers.image.revision="${BUNKO_REVISION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${BUNKO_VERSION}"
COPY dist/release/bunko.js dist/release/SHA256SUMS dist/release/LICENSE dist/release/THIRD_PARTY_NOTICES.md /opt/bunko/
RUN cd /opt/bunko && sha256sum --check SHA256SUMS \
 && test "$(bun bunko.js version)" = "$BUNKO_VERSION" \
 && printf '#!/bin/sh\nexec /usr/local/bin/bun --no-env-file --config=/dev/null /opt/bunko/bunko.js "$@"\n' > /usr/local/bin/bunko \
 && chmod 0555 /usr/local/bin/bunko \
 && chmod -R a-w /opt/bunko
ENV HOME=/home/bunko XDG_CACHE_HOME=/home/bunko/.cache BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
WORKDIR /work
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/bunko"]
CMD ["--help"]
