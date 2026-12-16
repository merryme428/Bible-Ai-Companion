import logging

from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exception_handlers import http_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.httpsredirect import HTTPSRedirectMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from starlette.exceptions import HTTPException as StarletteHTTPException

from backend import settings
from backend.bible_api import router as bible_router
from backend.ai_api import router as ai_router

from database.db_connection import engine
from backend.security.http_security import (
    RequestSizeLimitMiddleware,
    SecurityHeadersMiddleware,
    security_headers,
)
from backend.security.rate_limit_config import health_limit
from backend.security.rate_limiter import close_redis, get_rate_limiter_status

from backend.bookmarks import router as bookmarks_router
from backend.guest_sessions import router as guest_router
from backend.highlights import router as highlights_router
from backend.notes import router as notes_router
from backend.reading_history import router as reading_history_router
from backend.guest_preferences import router as preferences_router
from backend.ai_assistant import router as ai_assistant_router
from backend.devotional import router as devotional_router




logger = logging.getLogger("sheeps")


# ---------------------------------------------------------------------------
# Application lifecycle
# ---------------------------------------------------------------------------

def configure_logging() -> None:
    """Configure basic logging once, without overriding uvicorn's setup."""

    # "trace" is a uvicorn-only level; map it to DEBUG for app logging.
    level_name = "debug" if settings.LOG_LEVEL == "trace" else settings.LOG_LEVEL
    logging.basicConfig(
        level=level_name.upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    configure_logging()

    for warning in settings.validate_settings():
        logger.warning("Security configuration: %s", warning)

    logger.info(
        "Sheep's API starting (environment=%s, docs=%s)",
        settings.ENVIRONMENT,
        "enabled" if settings.ENABLE_DOCS else "disabled",
    )

    yield

    await close_redis()


app = FastAPI(
    title="Sheep's API",
    description="AI-Powered Bible Study Companion",
    version="1.0.0",
    docs_url="/docs" if settings.ENABLE_DOCS else None,
    redoc_url="/redoc" if settings.ENABLE_DOCS else None,
    openapi_url="/openapi.json" if settings.ENABLE_DOCS else None,
    debug=False,
    lifespan=lifespan,
)


# ---------------------------------------------------------------------------
# HTTP middleware
# ---------------------------------------------------------------------------

# Added first so the security-header middleware below (added last) is the
# outermost wrapper and can decorate every response.
app.add_middleware(
    RequestSizeLimitMiddleware,
    max_bytes=settings.MAX_REQUEST_BYTES,
)

if settings.FORCE_HTTPS:
    app.add_middleware(HTTPSRedirectMiddleware)

if settings.ALLOWED_HOSTS and "*" not in settings.ALLOWED_HOSTS:
    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=settings.ALLOWED_HOSTS,
    )

if settings.ALLOWED_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.ALLOWED_ORIGINS,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Accept",
            "Content-Type",
            "Authorization",
            "X-Requested-With",
        ],
        expose_headers=["Retry-After"],
        max_age=600,
    )

# Keep this last: it must wrap the other middleware.
app.add_middleware(SecurityHeadersMiddleware)


# ---------------------------------------------------------------------------
# Routers
# ---------------------------------------------------------------------------

app.include_router(bible_router)
if settings.ENABLE_AI_PREVIEW_ENDPOINT:
    app.include_router(ai_router)
app.include_router(guest_router)
app.include_router(bookmarks_router)
app.include_router(highlights_router)
app.include_router(notes_router)
app.include_router(reading_history_router)
app.include_router(preferences_router)
app.include_router(ai_assistant_router)
app.include_router(devotional_router)



# ---------------------------------------------------------------------------
# Error handling
# ---------------------------------------------------------------------------

def _json_security_headers(path: str = "/") -> dict[str, str]:
    return {
        name.decode("ascii"): value.decode("ascii")
        for name, value in security_headers(path)
    }


@app.exception_handler(StarletteHTTPException)
async def http_error_handler(
    request: Request,
    exc: StarletteHTTPException,
):
    # FastAPI's default handler already returns a safe ``{"detail": ...}``
    # body; reusing it keeps behaviour consistent.
    return await http_exception_handler(request, exc)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(
    request: Request,
    exc: RequestValidationError,
):
    # Deliberately omit ``input`` and ``ctx``. FastAPI's default response can
    # echo user-supplied note content or other sensitive fields back out.
    details = [
        {
            "loc": list(error.get("loc", ())),
            "msg": error.get("msg", "Invalid value."),
            "type": error.get("type", "value_error"),
        }
        for error in exc.errors()
    ]

    return JSONResponse(
        status_code=422,
        content={"detail": details},
    )


@app.exception_handler(SQLAlchemyError)
async def database_error_handler(
    request: Request,
    exc: SQLAlchemyError,
):
    # Avoid logging full SQL parameters at the default level: duplicate-key
    # errors can contain user-supplied values.
    logger.error(
        "Database error on %s %s (%s)",
        request.method,
        request.url.path,
        type(exc).__name__,
    )
    logger.debug("Database error detail", exc_info=exc)

    return JSONResponse(
        status_code=503,
        content={"detail": "A database error occurred. Please try again."},
    )


@app.exception_handler(Exception)
async def unhandled_error_handler(
    request: Request,
    exc: Exception,
):
    logger.exception(
        "Unhandled error on %s %s",
        request.method,
        request.url.path,
    )

    # This response is produced by Starlette's outermost error middleware,
    # outside the security-header middleware, so add the headers explicitly.
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error."},
        headers=_json_security_headers(request.url.path),
    )


# ---------------------------------------------------------------------------
# Health endpoints
# ---------------------------------------------------------------------------

@app.get("/api")
def api_home():
    return {
        "application": "Sheep's",
        "message": "Welcome to Sheep's API!",
        "status": "running",
    }


@app.get("/api/health")
def health_check():
    limiter_status = get_rate_limiter_status()
    return {
        "status": "healthy",
        "application": "Sheep's API",
        "rate_limiter": {
            "backend": limiter_status["backend"],
            "degraded": limiter_status["degraded"],
        },
    }


@app.get(
    "/api/health/database",
    tags=["Health"],
    dependencies=[Depends(health_limit)],
)
def database_health():
    try:
        with engine.connect() as connection:
            result = connection.execute(
                text("SELECT DATABASE(), VERSION()")
            )
            database, version = result.fetchone()

        response = {"status": "connected"}

        # Version and database names are useful locally but are unnecessary
        # reconnaissance information in production.
        if not settings.IS_PRODUCTION:
            response["database"] = database
            response["server_version"] = version

        return response

    except SQLAlchemyError:
        logger.exception("Database health check failed")

        raise HTTPException(
            status_code=503,
            detail="Database connection failed.",
        )


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------
# The single-page app is served by the API itself so browser requests are
# same-origin. That keeps the HttpOnly guest-session cookie working without
# CORS, and lets `python -m backend.run` serve the whole product.
#
# API routes are registered above, so they always win over the catch-all
# mount. Unknown paths fall through to the static app instead of a JSON 404.

_FRONTEND_DIR = settings.PROJECT_ROOT / "frontend"
_IMAGES_DIR = settings.PROJECT_ROOT / "images"

if _IMAGES_DIR.is_dir():
    app.mount(
        "/images",
        StaticFiles(directory=str(_IMAGES_DIR)),
        name="images",
    )

if _FRONTEND_DIR.is_dir():
    app.mount(
        "/",
        StaticFiles(directory=str(_FRONTEND_DIR), html=True),
        name="frontend",
    )
