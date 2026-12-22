FROM oven/bun:1.4.5-alpine AS base
WORKDIR /app

FROM base AS install
COPY package.json bun.lock ./
COPY scripts/install-hooks.sh ./scripts/
RUN bun install --frozen-lockfile --production

FROM base AS release
COPY --from=install /app/node_modules node_modules
COPY package.json tsconfig.json migrate.ts ./
COPY src ./src
COPY migrations ./migrations
COPY scripts/set-webhook.ts scripts/check.ts scripts/check-http.ts ./scripts/

EXPOSE 8000 8001

CMD ["sh", "-c", "bun migrate.ts && bun src/main.ts"]
