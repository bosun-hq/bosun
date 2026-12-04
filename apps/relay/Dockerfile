FROM oven/bun:1.4.3-slim
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps/relay ./apps/relay
RUN bun install --production --filter @bosun/relay
EXPOSE 3000
ENTRYPOINT ["/bin/sh", "/app/apps/relay/entrypoint.sh"]
CMD ["bun", "apps/relay/src/main.ts"]
