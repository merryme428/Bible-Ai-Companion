
from fastapi import APIRouter

from backend.ai_assistant.conversations import (
    router as conversations_router
)

from backend.ai_assistant.messages import (
    router as messages_router
)


router = APIRouter(
    prefix="/api/ai",
    tags=["AI Assistant"]
)

router.include_router(conversations_router)
router.include_router(messages_router)
