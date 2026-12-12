
from fastapi import APIRouter

from backend.guest_preferences.get_preferences import router as get_router

from backend.guest_preferences.update_preferences import router as update_router


router = APIRouter(
    prefix="/api/guest/preferences",
    tags=["Guest Preferences"]
)

router.include_router(get_router)
router.include_router(update_router)
