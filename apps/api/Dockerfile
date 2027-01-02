FROM oven/bun:1.4.3-slim AS admin
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY packages ./packages
COPY apps/admin ./apps/admin
RUN bun install --production --filter @bosun/admin && bun apps/admin/build.ts

FROM oven/bun:1.4.3-slim
LABEL dev.bosun.staging-testers-capability=2
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY --from=admin /app/apps/admin/dist ./apps/admin/dist
RUN bun install --production --filter @bosun/api
EXPOSE 3000
CMD ["bun", "apps/api/src/main.ts"]
