
from fastapi import APIRouter

from backend.guest_sessions.create_session import router as create_router
from backend.guest_sessions.validate_session import router as validate_router
from backend.guest_sessions.end_session import router as end_router


# Main Guest Sessions router
router = APIRouter(
    prefix="/api/guest",
    tags=["Guest Sessions"]
)

# Register individual session operations
router.include_router(create_router)
router.include_router(validate_router)
router.include_router(end_router)
