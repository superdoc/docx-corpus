# Runs `corpus backfill` nonstop. Build from the repository root:
#   docker build -f apps/cli/Dockerfile -t docx-corpus-backfill .
# Mount a volume writable by uid 1000 at /data for the state file and caches,
# and give it time to stop: `docker stop -t 360` lets a scrape finish its
# records in flight.
#
# The image also holds the extractor's Python environment, so overriding the
# command runs `corpus extract`, for example nonstop with 16 workers:
#   bun run apps/cli/src/index.ts extract --reextract docxir/1.0.0 -w 16 --watch
# `docker stop` ends it at once; the next start extracts the documents that
# were in flight.
FROM ghcr.io/astral-sh/uv:0.11.6@sha256:b1e699368d24c57cda93c338a57a8c5a119009ba809305cc8e86986d4a006754 AS uv

FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS extractor-python

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/python \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1
WORKDIR /app
# docxir is an editable path dependency of the extractor's project, so its
# source has to be there for the sync. The final image copies it to the same
# place.
COPY packages/extractor/docxir/ ./packages/extractor/docxir/
COPY packages/extractor/python/pyproject.toml packages/extractor/python/uv.lock ./packages/extractor/python/
RUN cd packages/extractor/python && uv sync --frozen --no-dev --managed-python --python 3.12.13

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

# The environment links to its interpreter and to docxir by absolute path, so
# both keep the paths they were built at.
COPY --from=extractor-python /opt/python/ /opt/python/
COPY --from=extractor-python /app/packages/extractor/python/.venv/ ./packages/extractor/python/.venv/

COPY tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/cli/ ./apps/cli/

RUN mkdir -p /data && chown bun:bun /data
ENV STORAGE_PATH=/data/corpus \
    XDG_CACHE_HOME=/data/cache
VOLUME /data
USER bun

CMD ["bun", "run", "apps/cli/src/index.ts", "backfill", "--state", "/data/backfill-state.json"]
