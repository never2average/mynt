# Build context: the project root. Serves the Expo web export for previews; store builds use your own pipeline.
# Base images are pinned by digest, so every build of this commit starts from the same bytes. To update one, change
# the tag and the digest together (docker buildx imagetools inspect <image>:<tag> prints the digest).
FROM node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY . .
# npm ci installs exactly what the committed package-lock.json lists, and fails without one or when it is out of
# step with a package.json: there is no unlocked install. After changing a dependency, run npm install and commit
# the lockfile. --no-audit only leaves npm's advisory printout out of the install; the dependency gate is
# `npm run audit` (package.json), which fails on a high or critical advisory and which Mynt runs on every build.
RUN npm ci --no-audit --no-fund -w mynt-sdk-react-native -w mobile \
 && npm run build -w mynt-sdk-react-native && npm run build -w mobile

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# Caddy ships with a file capability to bind low ports; it listens on a high one, and with all capabilities
# dropped and no-new-privileges the kernel won't exec a binary that asks for one. The capability is an attribute of
# the file, which a plain copy doesn't carry: the copy takes the original's place, and no package is installed to
# do it. Alpine's security updates since the base image was built come first.
RUN apk upgrade --no-cache && cp /usr/bin/caddy /usr/bin/caddy.plain && mv /usr/bin/caddy.plain /usr/bin/caddy
COPY --from=build /app/mobile/dist /srv
USER 1000
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8081/ || exit 1
CMD ["caddy", "file-server", "--root", "/srv", "--listen", ":8081"]
