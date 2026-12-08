# syntax=docker/dockerfile:1

###############################################################################
# build — compile TypeScript and drop dev dependencies
###############################################################################
FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev

###############################################################################
# runtime — Node + Google Chrome
#
# Google Chrome (not Chromium) is installed because Google's sign-in flow is
# far more likely to reject Chromium as an "insecure browser". Chrome is only
# needed for the one-time login and for silent cookie refresh; normal commands
# are plain HTTPS calls.
###############################################################################
FROM node:22-bookworm-slim AS runtime

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      fonts-liberation \
      gnupg \
      tini \
      xauth \
      xvfb \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY package.json /app/package.json
COPY docker/entrypoint.sh /usr/local/bin/entrypoint

RUN chmod 0755 /usr/local/bin/entrypoint \
 && mkdir -p /config /downloads \
 && chown -R node:node /app /config /downloads

USER node

# /config holds auth.json and the dedicated Chrome profile; mount it as a volume.
# /downloads is the default output location for bulk downloads.
ENV HOME=/home/node \
    GOOGLE_RECORDER_CONFIG_DIR=/config \
    GOOGLE_RECORDER_CHROME_NO_SANDBOX=1 \
    NODE_ENV=production \
    TINI_SUBREAPER=1

WORKDIR /downloads

VOLUME ["/config"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint"]
CMD ["--help"]
