"""FastAPI routes for the Daily Devotional feature."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from backend.devotional.service import get_today_devotional
from backend.security.rate_limit_config import devotional_read_limit
from database.db_connection import get_db

router = APIRouter(
    prefix="/api/devotional",
    tags=["Devotional"],
    dependencies=[Depends(devotional_read_limit)],
)


@router.get("/today")
async def read_today_devotional(
    db: Session = Depends(get_db),
):
    """Return today's English daily devotional (cached once per day)."""

    return await get_today_devotional(db, language="en")
