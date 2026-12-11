# Sinewave: the CMS dashboard, API, web player and SQLite database, in one container.
FROM node:22-alpine

# Headless Chromium takes the screenshots shown on web page cards in the dashboard (server/src/webpreview.js).
# Noto covers most scripts and emoji so pages don't render as boxes.
RUN apk add --no-cache chromium font-noto font-noto-emoji

ENV NODE_ENV=production \
    CHROMIUM_PATH=/usr/bin/chromium \
    PORT=8080 \
    DATA_DIR=/data \
    PLAYER_DIR=/app/player \
    PUID=1000 \
    PGID=1000

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/ ./
COPY player/ /app/player/

# The version comes from the git tag: CI passes VERSION (v0.8.0 -> 0.8.0). It is written into
# player/version.js, which the server, dashboard and player all read, and into package.json.
# Left empty (a plain local build), the repository's placeholder version stays.
ARG VERSION=
RUN if [ -n "$VERSION" ]; then \
      echo "$VERSION" | grep -Eq '^[0-9A-Za-z.+-]+$' || { echo "Invalid VERSION: $VERSION" >&2; exit 1; }; \
      sed -i "s/this, '[^']*')/this, '$VERSION')/" /app/player/version.js; \
      grep -q "this, '$VERSION')" /app/player/version.js || { echo "Could not stamp player/version.js" >&2; exit 1; }; \
      npm pkg set "version=$VERSION"; \
    fi

# The repository the version links to (the "repository" in package.json). CI passes the repository
# it builds, so an image built from a fork links to the fork. Left empty, package.json's stays.
ARG REPO_URL=
RUN if [ -n "$REPO_URL" ]; then \
      echo "$REPO_URL" | grep -Eq '^https://[A-Za-z0-9._~/-]+$' || { echo "Invalid REPO_URL: $REPO_URL" >&2; exit 1; }; \
      npm pkg set "repository=$REPO_URL"; \
    fi

RUN mkdir -p /data && chown -R node:node /data
VOLUME /data

EXPOSE 8080
# Checks the port the app really listens on: PORT is read from the container's environment each
# time the check runs, so a PORT set in docker-compose.yml (or `docker run -e`) is followed.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/healthz" >/dev/null || exit 1

# Starts as root only long enough to give /data to PUID:PGID, then drops to that user.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/start.js"]
