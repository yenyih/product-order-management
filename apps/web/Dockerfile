# Build context is the repository root.
FROM node:24.22.3-alpine AS build
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/domain/package.json packages/domain/
RUN pnpm install --frozen-lockfile
COPY apps/web apps/web
COPY packages/domain packages/domain
RUN pnpm build && rm -rf apps/web/.next/cache && pnpm --filter @esim/web deploy --prod /out

# pnpm also fetches the builds for other Linux systems than Alpine, over 100 MB.
RUN rm -rf /out/node_modules/.pnpm/*-gnu@*

FROM node:24.22.3-alpine
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/web/.next ./.next
# Our own server, which makes sure that a client can't choose its address. Node runs TypeScript.
COPY apps/web/server.ts apps/web/next.config.ts ./
COPY apps/web/lib/server ./lib/server
USER node
EXPOSE 3001
CMD ["node", "server.ts"]
