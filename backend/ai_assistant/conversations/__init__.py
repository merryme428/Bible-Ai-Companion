
from fastapi import APIRouter

from backend.ai_assistant.conversations.create_conversation import router as create_router
from backend.ai_assistant.conversations.list_conversations import router as list_router
from backend.ai_assistant.conversations.get_conversation import router as get_router
from backend.ai_assistant.conversations.delete_conversation import router as delete_router


router = APIRouter(
    prefix="/conversations",
    tags=["AI Conversations"]
)

router.include_router(create_router)
router.include_router(list_router)
router.include_router(get_router)
router.include_router(delete_router)
