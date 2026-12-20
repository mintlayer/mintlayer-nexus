# syntax=docker/dockerfile:1

ARG NODE_VERSION=22.24.0

# ── Build stage - runs natively on the CI host (no QEMU) ─────────────────────
# $BUILDPLATFORM is always the host arch (e.g. linux/amd64).
# TypeScript/Astro compilation is pure JS so this is safe.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY wasm-wrappers/ ./wasm-wrappers/
RUN npm ci

COPY . .
RUN npm run build

# ── Prod deps - pure JS/WASM (uses Node 22 built-in node:sqlite) ─────────────
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS prod-deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ── Production image ──────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS runner

# Run as an unprivileged user (S-M4): never root over wallet data.
# uid/gid 10001 is used by the image; docker-compose overrides user: with
# ML_USER_ID/ML_GROUP_ID so the process matches the host-mounted data dirs
# (they only need the image files to be world-readable, which they are).
RUN addgroup -g 10001 app && adduser -u 10001 -G app -D -H -s /sbin/nologin app

WORKDIR /app

COPY --from=builder --chown=app:app /app/dist           ./dist
COPY --from=builder --chown=app:app /app/wasm-wrappers  ./wasm-wrappers
COPY --from=builder --chown=app:app /app/package.json   ./package.json
COPY --from=builder --chown=app:app /app/scripts        ./scripts
COPY --from=prod-deps --chown=app:app /app/node_modules ./node_modules

# Writable request drop-box for the feature-enabler sidecar. The named volume
# copies this directory's mode on first use - without it the volume would
# initialize root-owned 0755 and the app could not write its request files.
# World-writable because compose lets the operator run the container as any
# uid (ML_USER_ID), so build-time ownership can never be guaranteed to match;
# the files themselves land 0600 and the sidecar reads them as root.
USER root
RUN install -d -m 0777 /config/feature-requests && install -d -m 1777 /run/nexus-signing
USER app

ENV HOST=0.0.0.0
ENV PORT=4321
EXPOSE 4321

USER app

CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/entry.mjs"]
