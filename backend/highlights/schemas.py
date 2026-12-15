
import re

from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.bible_ids import DEFAULT_TRANSLATION, normalize_translation_code


class HighlightCreate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid",
    )

    translation_code: str = DEFAULT_TRANSLATION

    book_id: str = Field(
        min_length=3,
        max_length=3
    )

    chapter_number: int = Field(
        ge=1,
        le=150
    )

    verse_number: int = Field(
        ge=1,
        le=176
    )

    highlight_color: Literal[
        "yellow",
        "green",
        "blue",
        "pink",
        "purple",
        "sage"
    ] = "sage"

    @field_validator("book_id")
    @classmethod
    def uppercase_book(cls, value):
        value = value.upper()

        if not re.fullmatch(
            r"(?:[A-Z]{3}|[1-3][A-Z]{2})",
            value
        ):
            raise ValueError("Invalid Bible book code.")

        return value

    @field_validator("translation_code")
    @classmethod
    def validate_translation(cls, value):
        return normalize_translation_code(value)
