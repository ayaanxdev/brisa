FROM ghcr.io/astral-sh/uv:python3.14-bookworm-slim AS builder

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

WORKDIR /app

COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project

COPY app ./app
COPY src ./src
RUN uv sync --frozen --no-dev --no-editable


FROM python:3.14-slim-bookworm AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH" \
    PORT=8000 \
    DATABASE_URL="sqlite:////tmp/brisa.db"

WORKDIR /app

RUN groupadd --system brisa && useradd --system --gid brisa brisa \
    && mkdir -p /app/data && chown -R brisa:brisa /app/data

COPY --from=builder --chown=brisa:brisa /app/.venv /app/.venv
COPY --from=builder --chown=brisa:brisa /app/app /app/app

USER brisa

EXPOSE 8000

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
