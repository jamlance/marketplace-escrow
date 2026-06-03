# Multi-stage build for the Escrow embedded app.
# Build context is the repo root (Coolify base_directory = /).

# --------------------------------------------------------------- builder
FROM node:20-alpine AS builder
WORKDIR /work
RUN apk add --no-cache git python3 make g++
RUN npm install -g pnpm@9

COPY package.json pnpm-workspace.yaml ./
COPY packages/core ./packages/core
COPY apps/escrow ./apps/escrow

RUN pnpm install --no-frozen-lockfile

WORKDIR /work/apps/escrow
RUN pnpm exec vite build

# --------------------------------------------------------------- runtime
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache git

COPY --from=builder /work/package.json /work/pnpm-workspace.yaml ./
COPY --from=builder /work/node_modules ./node_modules
COPY --from=builder /work/packages ./packages
COPY --from=builder /work/apps/escrow/package.json ./apps/escrow/package.json
COPY --from=builder /work/apps/escrow/node_modules ./apps/escrow/node_modules
COPY --from=builder /work/apps/escrow/dist ./apps/escrow/dist

COPY apps/escrow/server.js ./apps/escrow/server.js

EXPOSE 3000
ENV PORT=3000 HOST=0.0.0.0
WORKDIR /app/apps/escrow
CMD ["node", "server.js"]
