FROM --platform=$BUILDPLATFORM node:24.23.0-bookworm-slim AS build
WORKDIR /build
RUN npm install --global pnpm@12.26.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json vite.config.ts ./
COPY design-tokens/generated/tokens.css design-tokens/generated/tokens.css
COPY src src
COPY selfhost selfhost
COPY statements statements
COPY web web
RUN pnpm build:selfhost

FROM node:24.23.0-bookworm-slim
WORKDIR /app
COPY --from=build --chown=node:node /build/dist dist
COPY --chown=node:node migrations migrations
COPY --chown=node:node scripts/backup-restore-drill.mjs scripts/
ENV NODE_ENV=production LEDGER_HOST=0.0.0.0
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","dist/server/main.mjs"]
