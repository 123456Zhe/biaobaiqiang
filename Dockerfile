FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 build-essential ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
COPY prisma ./prisma
RUN npm install --no-audit --no-fund --registry=https://registry.npmjs.org

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npx prisma generate && npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
# prisma CLI 本体（其唯一依赖 @prisma/engines 已在上面 @prisma 里）：
# 启动时离线跑 db push，不依赖 npx 联网下载。
COPY --from=builder /app/node_modules/prisma ./node_modules/prisma

RUN mkdir -p /app/public/uploads /app/data
VOLUME ["/app/data", "/app/public/uploads"]

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -fs http://localhost:3000/ || exit 1

# 每次启动都同步 schema 到已有库（新库则建库）：已同步时是 no-op；
# 不加 --accept-data-loss，破坏性变更会让 db push 失败、容器拒绝启动，
# 而不是带着旧 schema 跑新代码在运行时爆 no such column。
CMD ["sh", "-c", "node /app/node_modules/prisma/build/index.js db push --skip-generate --schema=/app/prisma/schema.prisma && node server.js"]
