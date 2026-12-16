
from contextlib import contextmanager
import sys
from collections.abc import Iterator
from pathlib import Path

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL
from sqlalchemy.orm import Session, declarative_base, sessionmaker
from sqlalchemy.exc import SQLAlchemyError

# Allow `python database/db_connection.py` to keep working when the file is
# executed directly instead of as `python -m database.db_connection`.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import settings  # noqa: E402


# Database connection URL. Credentials come from backend/.env (or the real
# process environment) via backend.settings; URL.create escapes them safely.
DATABASE_URL = URL.create(
    drivername="mysql+pymysql",
    username=settings.DB_USER,
    password=settings.DB_PASSWORD,
    host=settings.DB_HOST,
    port=settings.DB_PORT,
    database=settings.DB_NAME,
)


# Optional TLS to the database server. Enable with DB_SSL=true and, ideally,
# DB_SSL_CA=/path/to/ca.pem so the server certificate is verified.
_connect_args: dict = {}

if settings.DB_SSL:
    _connect_args["ssl_verify_cert"] = True
    _connect_args["ssl_verify_identity"] = True

    if settings.DB_SSL_CA:
        _connect_args["ssl_ca"] = settings.DB_SSL_CA


# SQLAlchemy engine
engine = create_engine(
    DATABASE_URL,
    pool_pre_ping=True,
    pool_recycle=1800,
    pool_size=settings.DB_POOL_SIZE,
    max_overflow=settings.DB_MAX_OVERFLOW,
    pool_timeout=settings.DB_POOL_TIMEOUT,
    connect_args=_connect_args,
)


# Database session factory
SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine,
)


# Base class for future database models
Base = declarative_base()


@contextmanager
def open_db_session() -> Iterator[Session]:
    """Open and cleanly close a short-lived database session."""

    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@contextmanager
def db_session_scope(request=None) -> Iterator[Session]:
    """Open a fresh short-lived DB session, honoring FastAPI dependency overrides.

    Use this around discrete database operations in ``async`` routes that also
    perform external HTTP/AI I/O so no SQLAlchemy ``Session`` or pooled DB
    connection is ever held open across an ``await``.
    """

    provider = None
    if request is not None:
        app = getattr(request, "app", None)
        overrides = getattr(app, "dependency_overrides", None) or {}
        provider = overrides.get(get_db)

    if provider is None:
        with open_db_session() as db:
            yield db
        return

    gen = provider()
    db = next(gen)
    try:
        yield db
    finally:
        try:
            next(gen)
        except StopIteration:
            pass


# Database dependency for FastAPI routes. FastAPI caches this dependency per
# request, so nested dependencies share one session on pure-DB routes.
def get_db():
    with open_db_session() as db:
        yield db


# Standalone connection test
def test_db_connection():
    try:
        with engine.connect() as connection:
            result = connection.execute(
                text("SELECT DATABASE(), VERSION()")
            )

            database, version = result.fetchone()

        print("Database connection successful!")
        print(f"Database: {database}")
        print(f"Server version: {version}")

    except SQLAlchemyError as error:
        print("Database connection failed!")
        print(f"Error: {error}")


if __name__ == "__main__":
    test_db_connection()
