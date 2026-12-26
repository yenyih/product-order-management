# Build context is the repository root.
FROM node:24.22.3-alpine AS build
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/mocks/package.json apps/mocks/
COPY packages/domain/package.json packages/domain/
RUN pnpm install --frozen-lockfile
COPY apps/mocks apps/mocks
COPY packages/domain packages/domain
RUN pnpm build && pnpm --filter @esim/mocks deploy --prod /out

FROM node:24.22.3-alpine
ENV NODE_ENV=production \
  MOCK_CATALOGUE_FILE=/app/data/provider-products.json \
  MOCK_SAMPLE_ORDERS_FILE=/app/data/sample-orders.json
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY data ./data
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
