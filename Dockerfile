# Buglens: API + RCA worker + web UI in one image.

FROM node:20-alpine AS build
WORKDIR /app

COPY package*.json tsconfig.json ./
RUN npm ci
COPY src/ ./src/
RUN npx tsc -p tsconfig.json --outDir dist

COPY web/package*.json ./web/
RUN npm --prefix web ci
COPY web/ ./web/
RUN npm --prefix web run build

FROM node:20-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:20-alpine
WORKDIR /app

# git: the agent reads the deployed code from a local clone.
RUN apk add --no-cache git && \
    addgroup --system --gid 1001 buglens && \
    adduser --system --uid 1001 --ingroup buglens buglens && \
    mkdir -p /data/repos && chown buglens:buglens /data/repos

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY package.json .node-pg-migraterc.cjs ./
COPY migrations/ ./migrations/

ENV NODE_ENV=production \
    PORT=3000 \
    REPO_CACHE_DIR=/data/repos

USER buglens
EXPOSE 3000
VOLUME ["/data/repos"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -q --spider http://localhost:3000/api/health || exit 1

CMD ["sh", "-c", "npx node-pg-migrate up && node dist/src/main.js"]
