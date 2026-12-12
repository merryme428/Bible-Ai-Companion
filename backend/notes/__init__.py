
from fastapi import APIRouter

from backend.notes.create_note import router as create_router
from backend.notes.list_notes import router as list_router
from backend.notes.get_note import router as get_router
from backend.notes.update_note import router as update_router
from backend.notes.delete_note import router as delete_router


router = APIRouter(
    prefix="/api/notes",
    tags=["Personal Notes"]
)

router.include_router(create_router)
router.include_router(list_router)
router.include_router(get_router)
router.include_router(update_router)
router.include_router(delete_router)
