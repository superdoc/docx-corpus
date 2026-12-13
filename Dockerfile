FROM oven/bun:latest

WORKDIR /app

# Install Python and uv
RUN apt-get update && apt-get install -y python3 python3-venv curl postgresql-client --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH="/root/.local/bin:$PATH"

# Copy package files for caching. The set must match the workspaces array
# in the root package.json, otherwise bun install fails on missing workspaces.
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

# Install runtime TS dependencies only
RUN python3 -c "import json; p=json.load(open('package.json')); p.pop('devDependencies',None); json.dump(p,open('package.json','w'),indent=2)"
RUN bun install --ignore-scripts --no-frozen-lockfile

# Install Python dependencies (extractor). docxir is a path dependency of the
# extractor's project, so its source has to be there first.
COPY packages/extractor/docxir/ ./packages/extractor/docxir/
COPY packages/extractor/python/pyproject.toml packages/extractor/python/uv.lock ./packages/extractor/python/
RUN cd packages/extractor/python && uv sync --locked --no-cache

# Install Python dependencies (classification and export). `corpus classify`
# and `corpus export` run their scripts with `uv run` in this project, which
# reuses this environment.
COPY ml/pyproject.toml ml/uv.lock ml/.python-version ./ml/
RUN cd ml && uv sync --frozen --no-cache --no-default-groups --group classify

# Copy all source files
COPY tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/cli/ ./apps/cli/
COPY ml/ ./ml/
COPY scripts/ ./scripts/
COPY db/ ./db/

# Idle so operators can `docker exec` in for long runs.
ENTRYPOINT ["tail", "-f", "/dev/null"]
