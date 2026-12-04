FROM oven/bun:1.4.3-slim
LABEL dev.bosun.staging-testers-capability=2
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps/account ./apps/account
RUN bun install --production --filter @bosun/account
EXPOSE 3000
CMD ["bun", "apps/account/src/main.ts"]
