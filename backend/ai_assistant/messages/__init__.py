
from fastapi import APIRouter

from backend.ai_assistant.messages.create_message import router as create_router
from backend.ai_assistant.messages.list_messages import router as list_router
from backend.ai_assistant.messages.delete_message import router as delete_router


router = APIRouter(
    prefix="/conversations",
    tags=["AI Messages"]
)

router.include_router(create_router)
router.include_router(list_router)
router.include_router(delete_router)
