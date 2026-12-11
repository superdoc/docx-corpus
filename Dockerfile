FROM oven/bun:latest

WORKDIR /app

# Install Python and uv
RUN apt-get update && apt-get install -y python3 python3-venv curl --no-install-recommends \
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
COPY apps/cdx-filter/package.json ./apps/cdx-filter/
COPY apps/cli/package.json ./apps/cli/
COPY apps/site/package.json ./apps/site/

# Install TS dependencies (strip devDeps - biome/lefthook not needed in container)
RUN python3 -c "import json; p=json.load(open('package.json')); p.pop('devDependencies',None); json.dump(p,open('package.json','w'),indent=2)"
RUN bun install --ignore-scripts --no-frozen-lockfile

# Install Python dependencies (extractor)
COPY packages/extractor/python/pyproject.toml packages/extractor/python/uv.lock ./packages/extractor/python/
RUN cd packages/extractor/python && uv venv && \
    uv pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu --no-cache && \
    uv pip install -e . --no-cache

# Install Python dependencies (classification). `corpus classify` runs
# classify.py with `uv run` in this project, which reuses this environment.
COPY scripts/classification/pyproject.toml scripts/classification/uv.lock ./scripts/classification/
RUN cd scripts/classification && uv sync --frozen --no-cache

# Install Python dependencies (export — uses inline script deps, uv handles it at runtime)

# Copy all source files
COPY tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/cli/ ./apps/cli/
COPY scripts/ ./scripts/

# Idle so operators can `docker exec` in for long runs (see README).
ENTRYPOINT ["tail", "-f", "/dev/null"]
