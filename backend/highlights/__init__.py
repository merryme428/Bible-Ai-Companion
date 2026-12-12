
from fastapi import APIRouter

from backend.highlights.create_highlight import router as create_router
from backend.highlights.list_highlights import router as list_router
from backend.highlights.delete_highlight import router as delete_router


router = APIRouter(
    prefix="/api/highlights",
    tags=["Highlights"]
)

router.include_router(create_router)
router.include_router(list_router)
router.include_router(delete_router)
