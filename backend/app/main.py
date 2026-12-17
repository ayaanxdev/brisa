from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.responses import HTMLResponse
from scalar_fastapi import Theme, get_scalar_api_reference

from app.api.routes import router
from app.config import APP_NAME, APP_TAGLINE
from app.db import init_db


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    init_db()
    yield


app = FastAPI(
    title=APP_NAME,
    description=APP_TAGLINE,
    version="1.1.0",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)
app.include_router(router)


@app.get("/docs", include_in_schema=False)
async def scalar_docs() -> HTMLResponse:
    return get_scalar_api_reference(
        openapi_url=app.openapi_url,
        title=f"{APP_NAME} API Reference",
        theme=Theme.DEEP_SPACE,
        dark_mode=True,
        force_dark_mode_state="dark",
        default_open_all_tags=True,
        telemetry=False,
    )