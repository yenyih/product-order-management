# Build context is the repository root.
FROM node:24.22.3-alpine AS build
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/domain/package.json packages/domain/
RUN pnpm install --frozen-lockfile
COPY apps/api apps/api
COPY packages/domain packages/domain
RUN pnpm build && pnpm --filter @esim/api deploy /out

FROM build AS migrate-files
RUN node apps/api/keep-packages.ts /out prisma

FROM build AS app-files
RUN node apps/api/keep-packages.ts /out

# Runs once before the others: the migrations, then the seed. The only image with Prisma's command
# line. The folders are those of the repository, as the seed and Prisma's settings expect.
FROM node:24.22.3-alpine AS migrate
ENV NODE_ENV=production CHECKPOINT_DISABLE=1
WORKDIR /repo/apps/api
COPY --from=migrate-files /out/package.json ./
COPY --from=migrate-files /out/node_modules ./node_modules
COPY --from=migrate-files /out/dist ./dist
COPY apps/api/prisma ./prisma
COPY apps/api/prisma.config.ts ./
COPY data /repo/data
USER node
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && node prisma/seed.ts"]

# One image for both processes; Compose picks the entry point.
FROM node:24.22.3-alpine AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=app-files /out/package.json ./
COPY --from=app-files /out/node_modules ./node_modules
COPY --from=app-files /out/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
