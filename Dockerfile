# Builds the web app and the server into one image. The server serves the
# frontend, the API and the WebSockets on one port.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/crdt/package.json packages/crdt/
COPY packages/protocol/package.json packages/protocol/
COPY packages/client/package.json packages/client/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY packages packages
COPY server server
COPY web web
RUN npm run build -w @pairpad/web && npm run build -w @pairpad/server

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/crdt/package.json packages/crdt/
COPY packages/protocol/package.json packages/protocol/
COPY packages/client/package.json packages/client/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w @pairpad/server --include-workspace-root=false && npm cache clean --force
COPY --from=build /app/server/dist server/dist
COPY server/migrations server/migrations
COPY --from=build /app/web/dist web/dist
ENV WEB_DIST=/app/web/dist PORT=3001
EXPOSE 3001
USER node
CMD ["node", "server/dist/main.js"]
