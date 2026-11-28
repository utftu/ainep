FROM --platform=$BUILDPLATFORM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM dependencies AS build
COPY tsconfig.json ./
COPY src ./src
RUN bun run check && bun test && bun run build

FROM --platform=$BUILDPLATFORM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS production-dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.3.0@sha256:00cccad6e9c66bbacc250851f689168606aaea551ac473e908bbcf00a5645025 AS runtime
WORKDIR /app
# AINEP_AUTH_DIR is only a public mount path; credentials are supplied at runtime.
ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    AINEP_AUTH_DIR=/data
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist/ainep.js ./ainep.js
COPY LICENSE ./LICENSE
RUN mkdir /data && chown 1000:1000 /data && chmod 0700 /data
USER 1000:1000
EXPOSE 8443
ENTRYPOINT ["bun", "/app/ainep.js"]
