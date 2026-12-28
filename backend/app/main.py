from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from scalar_fastapi import Theme, get_scalar_api_reference
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.api.routes import router
from app.config import APP_NAME, APP_TAGLINE, APP_VERSION, settings
from app.db import init_db


class SecurityAndBodyLimitMiddleware:
    """Enforce max POST body size (HTTP 413) and quiet 500 JSON responses without tracebacks."""

    def __init__(self, app: ASGIApp, *, max_post_bytes: int | None = None) -> None:
        self.app = app
        self._explicit_max_post_bytes = max_post_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        max_bytes = (
            self._explicit_max_post_bytes
            if self._explicit_max_post_bytes is not None
            else int(settings.max_post_body_bytes)
        )
        app_receive = receive
        if scope.get("method") == "POST" and max_bytes > 0:
            for key, raw_val in scope.get("headers", ()):
                if key.lower() == b"content-length":
                    try:
                        content_length = int(raw_val.decode("ascii").strip())
                    except (UnicodeDecodeError, ValueError):
                        resp = JSONResponse(
                            status_code=400,
                            content={"detail": "Invalid Content-Length header."},
                        )
                        await resp(scope, receive, send)
                        return
                    if content_length > max_bytes:
                        resp = JSONResponse(
                            status_code=413,
                            content={"detail": "Request payload too large"},
                        )
                        await resp(scope, receive, send)
                        return

            buffered_messages: list[Message] = []
            total_bytes = 0
            while True:
                message = await receive()
                if message["type"] == "http.request":
                    total_bytes += len(message.get("body", b""))
                    if total_bytes > max_bytes:
                        resp = JSONResponse(
                            status_code=413,
                            content={"detail": "Request payload too large"},
                        )
                        await resp(scope, receive, send)
                        return
                    buffered_messages.append(message)
                    if not message.get("more_body", False):
                        break
                else:
                    buffered_messages.append(message)
                    break

            replay_idx = 0

            async def replay_receive() -> Message:
                nonlocal replay_idx
                if replay_idx < len(buffered_messages):
                    msg = buffered_messages[replay_idx]
                    replay_idx += 1
                    return msg
                return await receive()

            app_receive = replay_receive

        response_started = False

        async def guarded_send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, app_receive, guarded_send)
        except Exception:
            if not response_started:
                resp = JSONResponse(
                    status_code=500,
                    content={"detail": "Internal server error."},
                )
                await resp(scope, receive, send)
            else:
                raise


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    init_db()
    yield


app = FastAPI(
    title=APP_NAME,
    description=APP_TAGLINE,
    version=APP_VERSION,
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)


@app.exception_handler(Exception)
async def _quiet_unhandled_exception_handler(
    request: Request,
    exc: Exception,
) -> JSONResponse:
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error."},
    )


app.add_middleware(SecurityAndBodyLimitMiddleware)
if settings.cors_origin_list:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "Accept"],
    )
app.include_router(router)


SCALAR_OBSIDIAN_CSS = """
.dark-mode,
:root.dark-mode {
  --scalar-background-1: #09090b;
  --scalar-background-2: #111113;
  --scalar-background-3: #18181b;
  --scalar-background-accent: rgba(255, 255, 255, 0.06);
  --scalar-color-1: #fafafa;
  --scalar-color-2: #a1a1aa;
  --scalar-color-3: #71717a;
  --scalar-color-accent: #fafafa;
  --scalar-border-color: rgba(255, 255, 255, 0.08);
  --scalar-button-1: #18181b;
  --scalar-button-1-color: #fafafa;
  --scalar-button-1-hover: rgba(255, 255, 255, 0.08);
  --scalar-scrollbar-color: #27272a;
  --scalar-scrollbar-color-active: #3f3f46;
}
::selection {
  background: rgba(255, 255, 255, 0.16);
  color: #fafafa;
}
"""


@app.get("/docs", include_in_schema=False)
async def scalar_docs() -> HTMLResponse:
    return get_scalar_api_reference(
        openapi_url=app.openapi_url,
        title=f"{APP_NAME} API Reference",
        theme=Theme.DEFAULT,
        dark_mode=True,
        force_dark_mode_state="dark",
        default_open_all_tags=True,
        telemetry=False,
        custom_css=SCALAR_OBSIDIAN_CSS,
    )