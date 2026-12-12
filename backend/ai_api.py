from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, field_validator
from backend.ai_service import create_ai_preview
from backend.security.rate_limit_config import (
    ai_question_limit
)

router = APIRouter(
    prefix="/api/ai",
    tags=["AI Assistant"]
)


class AIQuestion(BaseModel):
    # Trims spaces so "   " can't slip past min_length. Unknown fields are
    # rejected instead of silently ignored.
    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid",
    )

    question: str = Field(
        min_length=1,
        max_length=2000
    )

    # Bible book codes are 3 characters and can start with 1-3
    # (e.g. GEN, JHN, 1SA, 2KI, 1CO, 3JN)
    book: str = Field(
        pattern=r"^[1-3A-Za-z][A-Za-z]{2}$"
    )

    chapter: int = Field(ge=1, le=150)

    verse: int | None = Field(
        default=None,
        ge=1,
        le=176
    )

    @field_validator("book")
    @classmethod
    def uppercase_book(cls, value: str) -> str:
        return value.upper()


class ScriptureVerse(BaseModel):
    number: int
    text: str


class ScriptureContext(BaseModel):
    reference: str
    translation: str
    verses: list[ScriptureVerse]
    scripture_text: str


class AIAnswer(BaseModel):
    status: str
    question: str
    answer: str
    scripture: ScriptureContext


@router.post("/ask", response_model=AIAnswer)
async def ask_ai(
    request: AIQuestion,
    _: None = Depends(ai_question_limit)
):

    result = await create_ai_preview(
        question=request.question,
        book=request.book,
        chapter=request.chapter,
        verse=request.verse
    )

    return result
