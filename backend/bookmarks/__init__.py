
from fastapi import APIRouter

from backend.bookmarks.create_bookmark import router as create_router
from backend.bookmarks.list_bookmarks import router as list_router
from backend.bookmarks.delete_bookmark import router as delete_router


router = APIRouter(
    prefix="/api/bookmarks",
    tags=["Bookmarks"]
)

router.include_router(create_router)
router.include_router(list_router)
router.include_router(delete_router)
