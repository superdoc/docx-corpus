# Runs `corpus backfill` nonstop. Build from the repository root:
#   docker build -f apps/cli/Dockerfile -t docx-corpus-backfill .
# Mount a volume writable by uid 1000 at /data for the state file and caches,
# and give it time to stop: `docker stop -t 360` lets a scrape finish its
# records in flight.
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

WORKDIR /app

# Every workspace's package.json has to be here for a frozen install.
COPY package.json bun.lock ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/scraper/package.json ./packages/scraper/
COPY packages/extractor/package.json ./packages/extractor/
COPY apps/api/package.json ./apps/api/
COPY apps/cc-fetch/package.json ./apps/cc-fetch/
COPY apps/cdx-filter/package.json ./apps/cdx-filter/
COPY apps/cli/package.json ./apps/cli/
COPY apps/files/package.json ./apps/files/
COPY apps/site/package.json ./apps/site/
COPY db/package.json ./db/
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @docx-corpus/cli

COPY tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/cli/ ./apps/cli/

RUN mkdir -p /data && chown bun:bun /data
ENV STORAGE_PATH=/data/corpus \
    XDG_CACHE_HOME=/data/cache
VOLUME /data
USER bun

CMD ["bun", "run", "apps/cli/src/index.ts", "backfill", "--state", "/data/backfill-state.json"]
