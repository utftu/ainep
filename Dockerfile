FROM --platform=$BUILDPLATFORM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM scratch AS cli-archive-amd64
ADD --checksum=sha256:7265b9b1ce68fce4e5b29e12bcfbb2c67a04c675d5b1f7698ed6d693e93422d2 https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-6126849739325440/linux-x64/cli_linux_x64.tar.gz /agy.tgz

FROM scratch AS cli-archive-arm64
ADD --checksum=sha256:bd48b7c4d813475221540ed0dc6e1b7bdc5403f7a7542dab0a7f420bd44ae54d https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-6126849739325440/linux-arm/cli_linux_arm64.tar.gz /agy.tgz

FROM cli-archive-${TARGETARCH} AS cli-archive
FROM dependencies AS antigravity-cli
ARG TARGETARCH
COPY --from=cli-archive /agy.tgz /tmp/agy.tgz
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) hash=10e4b681c388e020d56f25e07c1838d5dee2a23a57b2cd36bc354c02a58d212b6cbc3b0b7e713c8acd697ac1e74317abbd60aeebb6351ae21c3a158c7ecef8be ;; \
      arm64) hash=a3fd0c0844122e9c49471dca97064a34767291243466465be87ade0a258c2f3f36b206b3d0b3c4d281464a8541f56f8675c179952bb258b75d018b95e4d2bf23 ;; \
      *) exit 1 ;; \
    esac; \
    echo "$hash  /tmp/agy.tgz" | sha512sum -c -; \
    tar -xzOf /tmp/agy.tgz antigravity > /usr/local/bin/agy; chmod 0755 /usr/local/bin/agy

FROM scratch AS codex-amd64
ADD --checksum=sha256:a0bf572d2f93f056c6712a6da348e96078dc84f3885fd7be67807ef389cb3978 https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-x86_64-unknown-linux-musl.tar.gz /codex.tgz

FROM scratch AS codex-arm64
ADD --checksum=sha256:94eb707605ec2646b2e05b7edf7c4e7b3ccf02b16237c34ae9beb8cfb7f810a9 https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-aarch64-unknown-linux-musl.tar.gz /codex.tgz

FROM codex-${TARGETARCH} AS codex-archive
FROM dependencies AS codex-cli
ARG TARGETARCH
COPY --from=codex-archive /codex.tgz /tmp/codex.tgz
RUN set -eu; \
    case "$TARGETARCH" in amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; *) exit 1 ;; esac; \
    tar -xzOf /tmp/codex.tgz "codex-$arch-unknown-linux-musl" > /usr/local/bin/codex; \
    chmod 0755 /usr/local/bin/codex; \
    bun -e 'import {rootCertificates} from "node:tls"; if (!rootCertificates.length) process.exit(1); await Bun.write("/tmp/ca-certificates.crt", rootCertificates.join("\n") + "\n")'

FROM dependencies AS build
COPY tsconfig.json ./
COPY src ./src
RUN bun run check && bun test && bun run build

FROM --platform=$BUILDPLATFORM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS production-dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS runtime
LABEL com.utftu.ainep.antigravity-worker="1" com.utftu.ainep.codex-worker="1"
WORKDIR /app
# AINEP_AUTH_DIR is only a public mount path; credentials are supplied at runtime.
ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    AINEP_AUTH_DIR=/data
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist/ainep.js ./ainep.js
COPY --from=antigravity-cli /usr/local/bin/agy /usr/local/bin/agy
COPY --from=codex-cli /usr/local/bin/codex /usr/local/bin/codex
COPY --from=codex-cli /tmp/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY LICENSE ./LICENSE
RUN mkdir /data && chown 1000:1000 /data && chmod 0700 /data
USER 1000:1000
EXPOSE 8443
ENTRYPOINT ["bun", "/app/ainep.js"]
