
import re

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    model_validator
)

from backend.bible_ids import DEFAULT_TRANSLATION, normalize_translation_code


class NoteFields(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid",
    )

    title: str = Field(
        min_length=1,
        max_length=255
    )

    content: str = Field(
        min_length=1,
        max_length=16000
    )

    translation_code: str | None = None

    book_id: str | None = Field(
        default=None,
        min_length=3,
        max_length=3
    )

    chapter_number: int | None = Field(
        default=None,
        ge=1,
        le=150
    )

    verse_number: int | None = Field(
        default=None,
        ge=1,
        le=176
    )

    @model_validator(mode="after")
    def validate_bible_reference(self):

        # Ordinary note without a Bible reference
        if self.book_id is None:

            if any([
                self.translation_code,
                self.chapter_number,
                self.verse_number
            ]):
                raise ValueError(
                    "Bible reference information requires a book ID."
                )

            return self

        # Normalize Bible book code
        self.book_id = self.book_id.upper()

        if not re.fullmatch(
            r"(?:[A-Z]{3}|[1-3][A-Z]{2})",
            self.book_id
        ):
            raise ValueError("Invalid Bible book code.")

        # Chapter is required when a book is selected
        if self.chapter_number is None:
            raise ValueError(
                "Chapter number is required when a book is selected."
            )

        # Default to KJV for Bible-related notes.
        if self.translation_code is None:
            self.translation_code = DEFAULT_TRANSLATION
        else:
            self.translation_code = normalize_translation_code(
                self.translation_code
            )

        return self


class NoteCreate(NoteFields):
    pass


class NoteUpdate(NoteFields):
    pass
