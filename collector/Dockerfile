FROM node:26-alpine AS build
WORKDIR /app
COPY package.json ./package.json
COPY src/collector ./src/collector
COPY src/telemetry/schema.ts ./src/telemetry/schema.ts

FROM node:26-alpine AS runtime
RUN addgroup -S collector \
    && adduser -S -G collector collector \
    && mkdir -p /data \
    && chown collector:collector /data
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/src ./src
COPY collector/healthcheck.mjs ./healthcheck.mjs
ENV NODE_ENV=production \
    COLLECTOR_HOST=0.0.0.0 \
    COLLECTOR_PORT=3000 \
    COLLECTOR_DB_PATH=/data/collector.sqlite \
    COLLECTOR_MAX_TOKENS=10000 \
    COLLECTOR_RETENTION_DAYS=90
USER collector
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["node", "healthcheck.mjs"]
CMD ["node", "src/collector/main.ts"]
