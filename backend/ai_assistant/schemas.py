from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.bible_ids import normalize_translation_code


class ConversationCreate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    title: str = Field(
        default="New conversation",
        min_length=1,
        max_length=255
    )


class UserMessageCreate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    content: str = Field(
        min_length=1,
        max_length=20000
    )

    translation: str | None = Field(
        default=None,
        max_length=30,
    )

    @field_validator("translation")
    @classmethod
    def validate_translation(cls, value: str | None) -> str | None:
        if value is None:
            return None

        return normalize_translation_code(value)


class UserMessageRetry(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    translation: str | None = Field(
        default=None,
        max_length=30,
    )

    @field_validator("translation")
    @classmethod
    def validate_translation(cls, value: str | None) -> str | None:
        if value is None:
            return None

        return normalize_translation_code(value)
