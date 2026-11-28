# Build context: the project root. Serves the built app and proxies /api to the api service.
# Base images are pinned by digest, so every build of this commit starts from the same bytes. To update one, change
# the tag and the digest together (docker buildx imagetools inspect <image>:<tag> prints the digest).
FROM node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY . .
# npm ci installs exactly what the committed package-lock.json lists, and fails without one or when it is out of
# step with a package.json: there is no unlocked install. After changing a dependency, run npm install and commit
# the lockfile. --no-audit only leaves npm's advisory printout out of the install; the dependency gate is
# `npm run audit` (package.json), which fails on a high or critical advisory and which Mynt runs on every build.
RUN npm ci --no-audit --no-fund -w mynt-sdk -w web \
 && npm run build -w mynt-sdk && npm run build -w web

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# Caddy ships with a file capability to bind low ports; it listens on a high one, and with all capabilities
# dropped and no-new-privileges the kernel won't exec a binary that asks for one. The capability is an attribute of
# the file, which a plain copy doesn't carry: the copy takes the original's place, and no package is installed to
# do it. Alpine's security updates since the base image was built come first.
RUN apk upgrade --no-cache && cp /usr/bin/caddy /usr/bin/caddy.plain && mv /usr/bin/caddy.plain /usr/bin/caddy
COPY --from=build /app/web/dist /srv
COPY web/Caddyfile /etc/caddy/Caddyfile
# The container's filesystem is read-only (compose.yaml's x-hardening) and /tmp is its only writable place, so
# Caddy keeps its config autosave and instance id there instead of /config and /data.
ENV XDG_CONFIG_HOME=/tmp/caddy/config XDG_DATA_HOME=/tmp/caddy/data
USER 1000
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8080/ || exit 1
