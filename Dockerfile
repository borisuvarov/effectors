# An effectors server with the site, ready to join a market.
#
# The contracts come compiled with the repository (packages/protocol/src/evm),
# so the image needs no Solidity tools. Build:  docker build -t effectors-server .

FROM node:26-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/mcp/package.json packages/mcp/
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci

COPY . .
RUN npm run web:build


FROM node:26-bookworm-slim

WORKDIR /app
COPY --from=build /app /app

# The database, the stored files and the copy of the market live here: keep it on a volume.
RUN mkdir /data && chown node:node /data
VOLUME /data

ENV EFFECTORS_HOST=0.0.0.0 \
    EFFECTORS_PORT=3001 \
    EFFECTORS_DATA_DIR=/data \
    EFFECTORS_SITE_DIR=/app/packages/web/dist

USER node
EXPOSE 3001
# Healthy while the server follows the chain and its wallets can pay fees (GET /api/health).
# The first start reads the market's whole history, which takes a while on a public endpoint.
HEALTHCHECK --interval=30s --timeout=10s --start-period=15m --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.EFFECTORS_PORT || 3001) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node_modules/.bin/tsx", "packages/server/src/main.ts"]
