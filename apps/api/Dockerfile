FROM oven/bun:1.4.3-slim
LABEL dev.bosun.staging-testers-capability=2
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps/api ./apps/api
RUN bun install --production --filter @bosun/api
EXPOSE 3000
CMD ["bun", "apps/api/src/main.ts"]
