# Multi-stage image: compile TypeScript in the build stage; ship only runtime deps.
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --legacy-peer-deps

COPY functions ./functions
COPY tsconfig.json ./
COPY tsconfig.server.json ./
RUN npm run build:server
RUN npm prune --omit=dev --no-audit --no-fund --legacy-peer-deps

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV PORT=8787
WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node
EXPOSE 8787

# Liveness is intentionally independent from Supabase availability. Use
# /health/ready as the orchestrator readiness probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/functions/server.js"]
