
from fastapi import APIRouter

from backend.reading_history.record_reading import router as record_router
from backend.reading_history.list_reading_history import router as list_router
from backend.reading_history.get_reading_history import router as get_router
from backend.reading_history.delete_reading_history import router as delete_router


router = APIRouter(
    prefix="/api/reading-history",
    tags=["Reading History"]
)

router.include_router(record_router)
router.include_router(list_router)
router.include_router(get_router)
router.include_router(delete_router)
