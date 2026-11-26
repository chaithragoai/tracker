# Mac Activity Tracker — Node API + dashboard only.
# Swift mac-agent and Chrome extension stay on the Mac host.
#
# Build from repo root:
#   docker build -t mac-activity-tracker-server:local .
#
# Shared extension helpers live at /extension/lib so existing imports
# from src/services (../../../extension/lib/...) resolve correctly.

FROM node:20-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Application source (see .dockerignore)
COPY src ./src
COPY public ./public
COPY test ./test
COPY card_evidence_lexicon.json ./card_evidence_lexicon.json
COPY .env.example ./.env.example

# Shared PACA/privacy helpers: /extension/lib for server import paths;
# ./extension/lib for extension unit tests that import ../lib/*
COPY extension/lib /extension/lib
COPY extension/lib ./extension/lib
COPY extension/test ./extension/test

RUN mkdir -p /data \
  && chown -R node:node /data /app /extension

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    TRACKER_SUPPORT_DIR=/data \
    TRACKER_DB=/data/tracker.sqlite

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:8787/api/tracking/health >/dev/null || exit 1

CMD ["node", "src/index.js"]
